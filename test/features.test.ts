import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { beforeEach, describe, expect, it } from "vitest";
import { preToolUse, sessionEnd } from "../src/hooks.js";
import { Store } from "../src/store.js";
import { statusText } from "../src/summary.js";
import { isAllowed, runChecks, verdictsFrom } from "../src/verify.js";

let root: string;
let store: Store;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shift-feat-")));
  execFileSync("git", ["init", "-q"], { cwd: root });
  store = new Store(root);
  store.init();
});

const setConfig = (patch: object) =>
  fs.writeFileSync(path.join(root, ".shift/config.yml"), YAML.stringify({ ...store.config(), ...patch }));

describe("executable evidence", () => {
  it("allowlist matches prefixes and rejects shell metacharacters", () => {
    const allow = ["npm test", "node -e"];
    expect(isAllowed("npm test", allow)).toBe(true);
    expect(isAllowed("npm test -- login.spec.ts", allow)).toBe(true);
    expect(isAllowed("npm testx", allow)).toBe(false);
    expect(isAllowed("npm test; rm -rf /", allow)).toBe(false);
    expect(isAllowed("npm test && curl x", allow)).toBe(false);
    expect(isAllowed("npm test $(whoami)", allow)).toBe(false);
    expect(isAllowed("npm test > /etc/x", allow)).toBe(false);
    expect(isAllowed("rm -rf /", allow)).toBe(false);
    expect(isAllowed("anything", [""])).toBe(false);
  });

  it("runs allowed commands, lists the rest, maps to verdicts", () => {
    const h = store.createHandover("claude", {
      goal: "g",
      done: [
        { text: "passes", cmd: "node -e 0" },
        { text: "fails", cmd: 'node -e "process.exit(3)"' },
        { text: "not allowed", cmd: "ls" },
        { text: "no cmd" },
      ],
    });
    expect(store.getHandover(h.id).done[0].cmd).toBe("node -e 0");
    const results = runChecks(h, root, { mode: "allowlist", allow: ["node -e"], timeoutSeconds: 30 });
    expect(results.map((r) => [r.ran, r.exit ?? null])).toEqual([
      [true, 0],
      [false, null], // parentheses are shell metacharacters: never auto-run
      [false, null],
      [false, null],
    ]);
    const all = runChecks(h, root, { mode: "all", allow: [], timeoutSeconds: 30 });
    expect(all[1].exit).toBe(3);
    const v = verdictsFrom(all);
    expect(v.map((x) => x.verdict)).toEqual(["confirmed", "disputed", "confirmed", "unverified"]);
    const r = store.reviewHandover("codex", h.id, { verdicts: v, summary: "auto" });
    expect(r.result).toBe("disputed");
  });

  it("times out long commands", () => {
    const h = store.createHandover("claude", { goal: "g", done: [{ text: "slow", cmd: "sleep 5" }] });
    const [r] = runChecks(h, root, { mode: "all", allow: [], timeoutSeconds: 1 });
    expect(r.exit).toBeNull();
    expect(verdictsFrom([r])[0].verdict).toBe("disputed");
  });
});

describe("auto-claim", () => {
  const edit = (agent: string, f: string) =>
    preToolUse(agent, { cwd: root, tool_name: "Edit", tool_input: { file_path: path.join(root, f) } });

  it("locks the edited file, blocks others, renews silently, ignores .shift", () => {
    expect(edit("claude-code", "src/a.ts")).toBeUndefined();
    const [lock] = store.locks();
    expect(lock).toMatchObject({ path: "src/a.ts", agent: "claude", auto: true });
    expect(JSON.parse(edit("codex", "src/a.ts")!).hookSpecificOutput.permissionDecision).toBe("deny");
    edit("claude-code", "src/a.ts");
    expect(store.events().filter((e) => e.type === "lock.auto")).toHaveLength(1);
    edit("claude-code", ".shift/notes/x.md");
    expect(store.locks()).toHaveLength(1);
  });

  it("explicit claims are not downgraded and survive session end; auto locks do not", () => {
    store.claim("claude", ["src/keep.ts"], "mine");
    edit("claude-code", "src/keep.ts");
    edit("claude-code", "src/tmp.ts");
    expect(store.locks().find((l) => l.path === "src/keep.ts")?.auto).toBeUndefined();
    sessionEnd("claude-code", { cwd: root });
    expect(store.locks().map((l) => l.path)).toEqual(["src/keep.ts"]);
  });

  it("handover releases locks unless keep_locks", () => {
    store.claim("claude", ["src"], "r");
    store.createHandover("claude", { goal: "g", keep_locks: true });
    expect(store.locks()).toHaveLength(1);
    store.createHandover("claude", { goal: "g2" });
    expect(store.locks()).toHaveLength(0);
  });

  it("can be turned off", () => {
    setConfig({ auto_claim: false });
    edit("claude-code", "src/a.ts");
    expect(store.locks()).toHaveLength(0);
  });
});

describe("compaction", () => {
  function reviewed(n: number) {
    return Array.from({ length: n }, (_, i) => {
      const h = store.createHandover("claude", { goal: `task ${i}`, done: [{ text: "x" }] });
      store.reviewHandover("codex", h.id, { verdicts: [{ claim: 0, verdict: "confirmed" }], summary: "ok" });
      return h;
    });
  }

  it("selects old reviewed handovers and settled notes, never decisions or unread messages", () => {
    const hs = reviewed(7);
    const open = store.createHandover("claude", { goal: "still open" });
    store.addNote("claude", { text: "keep me", kind: "decision" });
    const unread = store.addNote("claude", { text: "unread", to: "codex" });
    const plain = store.addNote("claude", { text: "fyi" });
    const c = store.compactCandidates(5);
    expect(c.handovers.map((h) => h.id)).toEqual([hs[0].id, hs[1].id]);
    expect(c.reviews).toHaveLength(2);
    expect(store.compactCandidates(0).notes.map((n) => n.id)).toEqual([plain.id]);
    expect(() => store.compactCommit("gemini", "s", [open.id])).toThrow(/not archivable/);
    expect(() => store.compactCommit("gemini", "s", [unread.id])).toThrow(/not archivable/);
  });

  it("writes the summary, archives files, keeps them readable, shows summary in status", () => {
    const hs = reviewed(3);
    const reviewId = store.getHandover(hs[0].id).reviews[0];
    const moved = store.compactCommit("gemini", "# Summary\nlogin done", [hs[0].id]);
    expect(moved).toEqual([hs[0].id, reviewId]);
    expect(fs.existsSync(path.join(root, ".shift/archive/handovers", `${hs[0].id}.md`))).toBe(true);
    expect(fs.existsSync(path.join(root, ".shift/archive/reviews", `${reviewId}.md`))).toBe(true);
    expect(store.listHandovers().map((h) => h.id)).not.toContain(hs[0].id);
    expect(store.getHandover(hs[0].id).goal).toBe("task 0");
    expect(store.summary()).toMatchObject({ text: "# Summary\nlogin done", by: "gemini" });
    expect(statusText(store, "claude")).toContain("login done");
    expect(() => store.compactCommit("gemini", "  ", [])).toThrow(/empty/);
  });

  it("status suggests compaction past the threshold", () => {
    setConfig({ compact_threshold: 2 });
    reviewed(7);
    expect(statusText(store, "claude")).toMatch(/2 old handovers\/notes can be folded/);
  });
});

describe("notifications", () => {
  it("only fires for events a human cares about, and only when enabled", async () => {
    const { notificationFor } = await import("../src/notify.js");
    const ev = (type: string, summary: string) => ({ ts: "", agent: "codex", type, summary });
    expect(notificationFor(ev("handover.create", "→ any: login"))).toContain("codex handed over");
    expect(notificationFor(ev("handover.review", "disputed (1 disputed)"))).toContain("disputed");
    expect(notificationFor(ev("handover.review", "verified"))).toBeUndefined();
    expect(notificationFor(ev("note.note", "→ human: done for today"))).toContain("done for today");
    expect(notificationFor(ev("note.note", "fyi"))).toBeUndefined();
    expect(notificationFor(ev("lock.auto", "a.ts"))).toBeUndefined();

    const sent: string[] = [];
    store.notifier = (_cfg, msg) => sent.push(msg);
    store.addNote("codex", { text: "q?", kind: "question", to: "claude" });
    expect(sent).toEqual([]);
    setConfig({ notify: true });
    store.addNote("codex", { text: "q?", kind: "question", to: "claude" });
    store.claim("codex", ["x"], "r");
    expect(sent).toEqual(["codex (question): → claude: q?"]);
  });
});

describe("dashboard", () => {
  it("renders every section and escapes agent-written text", async () => {
    const { renderDashboard } = await import("../src/dashboard.js");
    store.createHandover("claude", { goal: "<script>alert(1)</script>", done: [{ text: "a & b", cmd: "npm test" }] });
    store.addNote("claude", { text: "use <pnpm>", kind: "decision" });
    const html = renderDashboard(store, { refreshSeconds: 5 });
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("a &amp; b");
    expect(html).toContain('http-equiv="refresh" content="5"');
    for (const id of ["handovers", "tasks", "agents", "locks", "notes", "activity", "commands"]) expect(html).toContain(`<h2 id="${id}">`);
    expect(html).toContain("live · 5s");
    expect(html).toContain("#D6FF72");
  });
});

describe("hook adapters", () => {
  const patch = `*** Begin Patch
*** Update File: src/a.ts
@@
-x
+y
*** Add File: src/new.ts
+z
*** Delete File: old.ts
*** End Patch`;

  it("parses apply_patch targets", async () => {
    const { patchPaths } = await import("../src/hooks.js");
    expect(patchPaths(patch)).toEqual(["src/a.ts", "src/new.ts", "old.ts"]);
  });

  it("codex: auto-claims every patched file and denies on conflict, never 'ask'", async () => {
    const { preToolUse } = await import("../src/hooks.js");
    setConfig({ lock_mode: "ask" });
    const call = (agent: string) =>
      preToolUse(agent, { cwd: root, tool_name: "apply_patch", tool_input: { command: patch } }, "codex");
    expect(call("codex")).toBeUndefined();
    expect(store.locks().map((l) => l.path).sort()).toEqual(["old.ts", "src/a.ts", "src/new.ts"]);
    const out = JSON.parse(call("claude")!);
    expect(out.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
  });

  it("gemini: deny shape and session-start shape", async () => {
    const { preToolUse, sessionStart } = await import("../src/hooks.js");
    store.claim("claude", ["src"], "refactor");
    const out = JSON.parse(preToolUse("gemini", { cwd: root, tool_name: "replace", tool_input: { file_path: path.join(root, "src/x.ts") } }, "gemini")!);
    expect(out.decision).toBe("deny");
    expect(out.reason).toContain("claude");
    const start = JSON.parse(sessionStart("gemini", { cwd: root }, "gemini")!);
    expect(start.hookSpecificOutput.additionalContext).toContain("shift");
    expect(start.hookSpecificOutput.hookEventName).toBeUndefined();
  });

  it("prints paste-ready configs", async () => {
    const { hooksConfig } = await import("../src/hooksconfig.js");
    const codex = hooksConfig("codex", "/opt/shift/dist/shiftctl.mjs");
    expect(codex).toContain('"^apply_patch$"');
    expect(codex).toContain("--format codex");
    const gemini = JSON.parse(hooksConfig("gemini", "/opt/shift/dist/shiftctl.mjs").split("\n").slice(1).join("\n"));
    expect(gemini.hooks.BeforeTool[0].matcher).toBe("write_file|replace");
  });
});

describe("init helpers", () => {
  it("picks AGENTS.md (+ GEMINI.md if present), appends the block once, refuses outside paths", async () => {
    const { appendSnippet, instructionFiles } = await import("../src/snippet.js");
    expect(instructionFiles(root)).toEqual([path.join(root, "AGENTS.md")]);
    fs.writeFileSync(path.join(root, "GEMINI.md"), "# mine\n");
    expect(instructionFiles(root)).toEqual([path.join(root, "AGENTS.md"), path.join(root, "GEMINI.md")]);
    expect(instructionFiles(root, [".cursor/rules/shift.mdc"])).toEqual([path.join(root, ".cursor/rules/shift.mdc")]);
    expect(() => instructionFiles(root, ["../x.md"])).toThrow(/outside/);
    const g = path.join(root, "GEMINI.md");
    expect(appendSnippet(g)).toMatch(/Added/);
    expect(appendSnippet(g)).toMatch(/already/);
    const text = fs.readFileSync(g, "utf8");
    expect(text.startsWith("# mine\n\n<!-- shift:begin -->")).toBe(true);
    expect(text.match(/shift:begin/g)).toHaveLength(1);
    expect(appendSnippet(path.join(root, ".cursor/rules/shift.mdc"))).toMatch(/Added/);
  });
});

describe("pixel + terminal theme", () => {
  it("wordmark is 7 rows, one glyph column gap, svg uses crisp rects", async () => {
    const { wordmark, pixelSvg, MARK } = await import("../src/pixel.js");
    const wm = wordmark();
    expect(wm).toHaveLength(7);
    expect(wm[0]).toHaveLength(5 * 5 + 4);
    const svg = pixelSvg(MARK, { size: 16, title: "shift" });
    expect(svg).toContain('shape-rendering="crispEdges"');
    expect(svg).toContain('aria-label="shift"');
    expect(svg.match(/<rect/g)!.length).toBe(8); // one merged run per row
  });

  it("emits no escape codes with NO_COLOR, styles status sections with color", async () => {
    const term = await import("../src/term.js");
    const text = 'shift · you are "claude"\n\nHandovers waiting for you:\n  - ho-1 [disputed] a → b: x\n\nNothing pending.';
    process.env.NO_COLOR = "1";
    const plain = term.styleStatus(text);
    expect(plain).not.toMatch(/\x1b\[/);
    expect(plain).toContain("■ HANDOVERS WAITING FOR YOU");
    expect(plain).toContain("  ▪ ho-1 [disputed]");
    delete process.env.NO_COLOR;
    process.env.FORCE_COLOR = "1";
    expect(term.styleStatus(text)).toContain("\x1b[38;2;255;107;107m[disputed]");
    expect(term.banner().split("\n")).toHaveLength(4);
    delete process.env.FORCE_COLOR;
  });
});
