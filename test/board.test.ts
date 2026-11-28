import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { beforeEach, describe, expect, it } from "vitest";
import { preToolUse, stop } from "../src/hooks.js";
import { agentStats, renderStats } from "../src/stats.js";
import { Store } from "../src/store.js";
import { statusText } from "../src/summary.js";
import { addTask, getTask, linkHandover, readyTasks, reviewAndSync, takeTask, updateTask } from "../src/tasks.js";

let root: string;
let store: Store;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shift-board-")));
  store = new Store(root);
  store.init();
});

const setConfig = (patch: object) =>
  fs.writeFileSync(path.join(root, ".shift/config.yml"), YAML.stringify({ ...store.config(), ...patch }));

describe("task board", () => {
  it("adds, orders by dependencies, takes, finishes", () => {
    const a = addTask(store, "claude", { title: "schema" });
    const b = addTask(store, "claude", { title: "api", depends_on: [a.id] });
    expect(readyTasks(store).map((t) => t.id)).toEqual([a.id]);
    expect(() => takeTask(store, "codex", b.id)).toThrow(/waits on/);
    expect(takeTask(store, "codex", a.id)).toMatchObject({ owner: "codex", status: "doing" });
    expect(() => takeTask(store, "gemini", a.id)).toThrow(/owned by codex/);
    expect(readyTasks(store)).toEqual([]);
    updateTask(store, "codex", a.id, { status: "done", note: "migrated" });
    expect(readyTasks(store).map((t) => t.id)).toEqual([b.id]);
    const hist = getTask(store, a.id).history.map((h) => h.change);
    expect(hist).toEqual(["created", "took it", "doing → done; note: migrated"]);
  });

  it("rejects unknown deps, self deps and cycles", () => {
    const a = addTask(store, "claude", { title: "a" });
    const b = addTask(store, "claude", { title: "b", depends_on: [a.id] });
    expect(() => addTask(store, "claude", { title: "c", depends_on: ["tk-20260101-000000000-0000"] })).toThrow(/unknown task/);
    expect(() => updateTask(store, "claude", a.id, { depends_on: [a.id] })).toThrow(/itself/);
    expect(() => updateTask(store, "claude", a.id, { depends_on: [b.id] })).toThrow(/cycle/);
  });

  it("todo puts a task back unowned; force takes over", () => {
    const a = addTask(store, "claude", { title: "a", owner: "claude" });
    expect(a.status).toBe("doing");
    expect(takeTask(store, "codex", a.id, { force: true }).history.at(-1)?.change).toBe("took over from claude");
    const back = updateTask(store, "codex", a.id, { status: "todo" });
    expect(back.owner).toBeUndefined();
    expect(() => addTask(store, "x", { title: "  " })).toThrow(/empty/);
  });

  it("links handovers and shows tasks in status", () => {
    const a = addTask(store, "claude", { title: "login page" });
    takeTask(store, "claude", a.id);
    const ready = addTask(store, "claude", { title: "docs" });
    const h = store.createHandover("claude", { goal: "g", tasks: [a.id] });
    linkHandover(store, "claude", h.id, [a.id]);
    expect(getTask(store, a.id).handovers).toEqual([h.id]);
    expect(store.getHandover(h.id).tasks).toEqual([a.id]);
    const s = statusText(store, "claude");
    expect(s).toMatch(/Your open tasks:\n.*login page/);
    expect(statusText(store, "codex")).toContain(ready.id);
  });
});

describe("dispute reopens tasks", () => {
  it("moves done tasks of a disputed handover back to doing, leaves others alone", () => {
    const a = addTask(store, "claude", { title: "a" });
    const b = addTask(store, "claude", { title: "b" });
    takeTask(store, "codex", a.id);
    updateTask(store, "codex", a.id, { status: "done" });
    updateTask(store, "codex", b.id, { status: "blocked", note: "waiting" });
    const h = store.createHandover("codex", { goal: "g", tasks: [a.id, b.id], done: [{ text: "x" }] });
    const ok = store.createHandover("codex", { goal: "g2", tasks: [a.id], done: [{ text: "y" }] });
    expect(reviewAndSync(store, "claude", ok.id, { verdicts: [{ claim: 0, verdict: "confirmed" }], summary: "" }).reopened).toEqual([]);
    const { review, reopened } = reviewAndSync(store, "claude", h.id, { verdicts: [{ claim: 0, verdict: "disputed" }], summary: "" });
    expect(review.result).toBe("disputed");
    expect(reopened.map((t) => t.id)).toEqual([a.id]);
    expect(getTask(store, a.id)).toMatchObject({ status: "doing", owner: "codex" });
    expect(getTask(store, a.id).history.at(-1)?.change).toContain("disputed");
    expect(getTask(store, b.id).status).toBe("blocked");
  });
});

describe("stats", () => {
  it("counts latest review per handover and reviewer activity, archived included", () => {
    const claims = [{ text: "1" }, { text: "2" }];
    const h1 = store.createHandover("claude", { goal: "a", done: claims });
    store.reviewHandover("codex", h1.id, { verdicts: [{ claim: 0, verdict: "disputed" }], summary: "" });
    store.reviewHandover("gemini", h1.id, { verdicts: [{ claim: 0, verdict: "confirmed" }, { claim: 1, verdict: "confirmed" }], summary: "" });
    const h2 = store.createHandover("claude", { goal: "b", done: claims });
    store.reviewHandover("codex", h2.id, { verdicts: [{ claim: 0, verdict: "disputed" }, { claim: 1, verdict: "confirmed" }], summary: "" });
    store.createHandover("codex", { goal: "c" });
    store.compactCommit("claude", "summary", [h1.id]);
    const st = agentStats(store);
    const claude = st.find((s) => s.agent === "claude")!;
    expect(claude).toMatchObject({ handovers: 2, reviewed: 2, claims: 4, confirmed: 3, disputed: 1, unverified: 0 });
    expect(claude.dispute_rate).toBeCloseTo(0.25);
    expect(st.find((s) => s.agent === "codex")).toMatchObject({ handovers: 1, reviews_given: 2, disputes_raised: 2 });
    expect(renderStats(st)).toContain("| claude | 2 | 2 | 4 | 3 | 1 | 0 | 25% |");
  });
});

describe("presence", () => {
  it("tracks active agents and drops auto locks of silent agents only", () => {
    let now = new Date("2026-01-01T00:00:00Z");
    const s = new Store(root, () => now);
    s.touch("claude");
    s.claim("claude", ["auto.ts"], "editing (auto)", 600, { auto: true });
    s.claim("claude", ["explicit.ts"], "mine", 600);
    expect(s.activeAgents().map((a) => a.agent)).toEqual(["claude"]);
    now = new Date("2026-01-01T00:15:00Z");
    expect(s.activeAgents()).toEqual([]);
    expect(s.locks()).toHaveLength(2);
    now = new Date("2026-01-01T00:21:00Z");
    expect(s.locks().map((l) => l.path)).toEqual(["explicit.ts"]);
    s.touch("claude");
    expect(s.locks()).toHaveLength(2); // back alive: auto lock counts again until it expires
  });

  it("throttles writes", () => {
    let now = new Date("2026-01-01T00:00:00Z");
    const s = new Store(root, () => now);
    s.touch("claude");
    now = new Date("2026-01-01T00:00:10Z");
    s.touch("claude");
    expect(s.presence().claude.last_seen).toBe("2026-01-01T00:00:00.000Z");
    now = new Date("2026-01-01T00:01:00Z");
    s.touch("claude");
    expect(s.presence().claude.last_seen).toBe("2026-01-01T00:01:00.000Z");
  });

  it("init adds new gitignore entries to old projects", () => {
    fs.writeFileSync(path.join(root, ".shift/.gitignore"), "locks.json\n.mutex/\n*.tmp\n");
    store.init();
    expect(fs.readFileSync(path.join(root, ".shift/.gitignore"), "utf8")).toContain("presence.json");
  });
});

describe("stop hook reminder", () => {
  const edit = (f: string) => preToolUse("claude-code", { cwd: root, tool_name: "Edit", tool_input: { file_path: path.join(root, f) } });

  it("is off by default", () => {
    edit("a.ts");
    expect(stop("claude-code", { cwd: root })).toBeUndefined();
  });

  it("reminds once when edits are not handed over, never inside a stop-hook loop", () => {
    setConfig({ remind_handover: true });
    expect(stop("claude-code", { cwd: root })).toBeUndefined(); // nothing edited
    edit("a.ts");
    expect(stop("claude-code", { cwd: root, stop_hook_active: true })).toBeUndefined();
    const out = JSON.parse(stop("claude-code", { cwd: root })!);
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("a.ts");
    expect(stop("claude-code", { cwd: root })).toBeUndefined(); // within remind interval
  });

  it("stays quiet after a handover", () => {
    setConfig({ remind_handover: true });
    edit("a.ts");
    store.createHandover("claude", { goal: "g" });
    expect(stop("claude-code", { cwd: root })).toBeUndefined();
  });
});
