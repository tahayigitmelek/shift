import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { preToolUse, sessionStart } from "../src/hooks.js";
import { normalizeAgent, resolveAgent } from "../src/identity.js";
import { Store } from "../src/store.js";

let root: string;
let store: Store;

function sh(...args: string[]) {
  execFileSync("git", args, { cwd: root, stdio: "ignore" });
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shift-test-")));
  sh("init", "-q");
  sh("config", "user.email", "t@t");
  sh("config", "user.name", "t");
  fs.writeFileSync(path.join(root, "a.txt"), "a");
  sh("add", ".");
  sh("commit", "-qm", "init");
  store = new Store(root);
});

describe("identity", () => {
  it("normalizes known MCP client names", () => {
    expect(normalizeAgent("claude-code")).toBe("claude");
    expect(normalizeAgent("codex-mcp-client")).toBe("codex");
    expect(normalizeAgent("gemini-cli-mcp-client")).toBe("gemini");
    expect(normalizeAgent("Some Tool CLI")).toBe("some-tool");
  });
  it("lets SHIFT_AGENT win", () => {
    expect(resolveAgent("claude-code", { SHIFT_AGENT: "claude-2" })).toBe("claude-2");
    expect(resolveAgent(undefined, {})).toBe("unknown");
  });
});

describe("handovers", () => {
  it("creates with git data and shows up as pending for others only", () => {
    fs.writeFileSync(path.join(root, "b.txt"), "b");
    const h = store.createHandover("claude", { goal: "add b", done: [{ text: "wrote b.txt", evidence: "cat b.txt" }] });
    expect(h.status).toBe("open");
    expect(h.to).toBe("all");
    expect(h.git?.dirty).toBe(true);
    expect(h.files).toContain("b.txt");
    expect(store.pendingFor("codex").map((x) => x.id)).toEqual([h.id]);
    expect(store.pendingFor("claude")).toEqual([]);
    expect(fs.readFileSync(path.join(root, ".shift/handovers", `${h.id}.md`), "utf8")).toContain("## Done (claims)");
  });

  it("uses the previous handover HEAD as base for the changed-file range", () => {
    store.createHandover("claude", { goal: "first" });
    fs.writeFileSync(path.join(root, "c.txt"), "c");
    sh("add", "c.txt");
    sh("commit", "-qm", "c");
    const h2 = store.createHandover("codex", { goal: "second" });
    expect(h2.git?.base).toBeDefined();
    expect(h2.files).toEqual(["c.txt"]);
  });

  it("respects addressing", () => {
    const h = store.createHandover("claude", { goal: "x", to: "gemini" });
    expect(store.pendingFor("codex")).toEqual([]);
    expect(store.pendingFor("gemini").map((x) => x.id)).toEqual([h.id]);
  });

  it("ack is exclusive and refuses own handover", () => {
    const h = store.createHandover("claude", { goal: "x" });
    expect(() => store.ackHandover("claude", h.id)).toThrow(/own/);
    expect(store.ackHandover("codex", h.id).acked_by).toBe("codex");
    expect(store.ackHandover("codex", h.id).status).toBe("acked"); // idempotent
    expect(() => store.ackHandover("gemini", h.id)).toThrow(/already acked/);
    expect(store.pendingFor("gemini")).toEqual([]);
    expect(store.pendingFor("codex").map((x) => x.id)).toEqual([h.id]);
  });

  it("review computes verified / partial / disputed", () => {
    const claims = [{ text: "one" }, { text: "two" }];
    const a = store.createHandover("claude", { goal: "a", done: claims });
    const b = store.createHandover("claude", { goal: "b", done: claims });
    const c = store.createHandover("claude", { goal: "c", done: claims });
    const all = (v: "confirmed") => [{ claim: 0, verdict: v }, { claim: 1, verdict: v }];
    expect(store.reviewHandover("codex", a.id, { verdicts: all("confirmed"), summary: "ok" }).result).toBe("verified");
    expect(store.reviewHandover("codex", b.id, { verdicts: [{ claim: 0, verdict: "confirmed" }], summary: "" }).result).toBe("partial");
    const r = store.reviewHandover("codex", c.id, {
      verdicts: [{ claim: 0, verdict: "confirmed" }, { claim: 1, verdict: "disputed", note: "test fails" }],
      summary: "",
    });
    expect(r.result).toBe("disputed");
    const hc = store.getHandover(c.id);
    expect(hc.status).toBe("disputed");
    expect(hc.reviews).toEqual([r.id]);
    expect(store.getReview(r.id).verdicts[1].note).toBe("test fails");
    expect(() => store.reviewHandover("codex", a.id, { verdicts: [{ claim: 5, verdict: "confirmed" }], summary: "" })).toThrow(/out of range/);
    expect(() => store.reviewHandover("claude", a.id, { verdicts: [], summary: "" })).toThrow(/own/);
  });

  it("rejects path traversal ids", () => {
    expect(() => store.getHandover("../../etc/passwd")).toThrow(/invalid id/);
  });

  it("supersedes prior open handovers from the same session and caps superseded history", () => {
    const h1 = store.createHandover("antigravity#1", { goal: "step 1" });
    const h2 = store.createHandover("antigravity#1", { goal: "step 2" });
    const h3 = store.createHandover("antigravity#1", { goal: "step 3" });
    const h4 = store.createHandover("antigravity#1", { goal: "step 4" });
    expect(store.listHandovers({ status: ["open"] }).map((h) => h.id)).toEqual([h4.id]);
    const sup = store.listHandovers({ status: ["superseded"] });
    expect(sup.map((h) => h.id)).toEqual([h2.id, h3.id]);
    expect(store.getHandover(h3.id).superseded_by).toBe(h4.id);
    expect(() => store.getHandover(h1.id)).toThrow(/not found/);
  });
});

describe("notes and inbox", () => {
  it("delivers addressed notes once", () => {
    store.addNote("claude", { text: "why X?", kind: "question", to: "codex" });
    store.addNote("claude", { text: "use pnpm", kind: "decision" });
    store.addNote("claude", { text: "heads up", to: "all" });
    expect(store.unreadFor("codex")).toHaveLength(2);
    expect(store.unreadFor("claude")).toHaveLength(0);
    expect(store.readInbox("codex")).toHaveLength(2);
    expect(store.readInbox("codex")).toHaveLength(0);
    expect(store.unreadFor("gemini")).toHaveLength(1);
    expect(store.listNotes({ kind: ["decision"] }).map((n) => n.text)).toEqual(["use pnpm"]);
  });
});

describe("locks", () => {
  it("claims, detects overlap both ways, releases", () => {
    expect(store.claim("claude", ["src/auth"], "refactor").claimed).toHaveLength(1);
    expect(store.conflicts("codex", ["src/auth/login.ts"])).toHaveLength(1);
    expect(store.conflicts("codex", ["src"])).toHaveLength(1);
    expect(store.conflicts("codex", ["src/other.ts"])).toHaveLength(0);
    expect(store.conflicts("claude", ["src/auth/login.ts"])).toHaveLength(0);
    expect(store.claim("codex", ["src/auth/x.ts"], "fix").conflicts).toHaveLength(1);
    expect(store.release("claude").map((l) => l.path)).toEqual(["src/auth"]);
    expect(store.claim("codex", ["src/auth/x.ts"], "fix").claimed).toHaveLength(1);
  });

  it("drops expired locks", () => {
    let now = new Date("2026-01-01T00:00:00Z");
    const s = new Store(root, () => now);
    s.claim("claude", ["a.txt"], "r", 10);
    expect(s.conflicts("codex", ["a.txt"])).toHaveLength(1);
    now = new Date("2026-01-01T00:11:00Z");
    expect(s.conflicts("codex", ["a.txt"])).toHaveLength(0);
  });

  it("refuses paths outside the project", () => {
    expect(() => store.claim("claude", ["../x"], "r")).toThrow(/outside/);
  });
});

describe("hooks", () => {
  it("are silent when shift is not initialized", () => {
    expect(sessionStart("claude-code", { cwd: root })).toBeUndefined();
    expect(preToolUse("claude-code", { cwd: root, tool_input: { file_path: path.join(root, "a.txt") } })).toBeUndefined();
  });

  it("session-start injects pending work", () => {
    const h = store.createHandover("codex", { goal: "finish login" });
    const out = JSON.parse(sessionStart("claude-code", { cwd: root })!);
    expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(out.hookSpecificOutput.additionalContext).toContain(h.id);
  });

  it("pre-tool-use denies edits to paths locked by others", () => {
    store.claim("codex", ["src"], "big refactor");
    const input = (f: string) => ({ cwd: root, tool_name: "Edit", tool_input: { file_path: path.join(root, f) } });
    const out = JSON.parse(preToolUse("claude-code", input("src/x.ts"))!);
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("codex");
    expect(preToolUse("claude-code", input("a.txt"))).toBeUndefined();
    expect(preToolUse("codex", input("src/x.ts"))).toBeUndefined();
  });
});
