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
    expect(html).toContain('data-refresh="5"');
    expect(html).not.toContain('http-equiv="refresh"');
    for (const id of ["handovers", "tasks", "agents", "locks", "notes", "activity", "commands"]) expect(html).toContain(`<h2 id="${id}">`);
    expect(html).toContain("live · updated just now");
    expect(html).toContain('data-active-ms="600000"');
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
    expect(() => JSON.parse(codex)).not.toThrow();
    const gemini = JSON.parse(hooksConfig("gemini", "/opt/shift/dist/shiftctl.mjs"));
    expect(JSON.parse(codex).hooks.SessionStart[0].matcher).toContain("fork");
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

describe("codex fail-closed scope", () => {
  const garbage = { tool_name: "apply_patch", tool_input: { command: "not a patch" } };

  it("leaves projects without shift alone", async () => {
    const { preToolUse, codexFailsClosed } = await import("../src/hooks.js");
    const bare = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shift-bare-")));
    expect(preToolUse("codex", { cwd: bare, ...garbage }, "codex")).toBeUndefined();
    expect(codexFailsClosed(bare)).toBe(false);
  });

  it("denies unreadable patches where locks are enforced, not when lock_mode is off", async () => {
    const { preToolUse, codexFailsClosed } = await import("../src/hooks.js");
    const out = JSON.parse(preToolUse("codex", { cwd: root, ...garbage }, "codex")!);
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(codexFailsClosed(root)).toBe(true);
    setConfig({ lock_mode: "off" });
    expect(preToolUse("codex", { cwd: root, ...garbage }, "codex")).toBeUndefined();
    expect(codexFailsClosed(root)).toBe(false);
    fs.writeFileSync(path.join(root, ".shift/config.yml"), "lock_mode: [unclosed");
    expect(codexFailsClosed(root)).toBe(true);
  });

  it("other hosts never fail closed on an unreadable call", async () => {
    const { preToolUse } = await import("../src/hooks.js");
    expect(preToolUse("claude-code", { cwd: root, ...garbage }, "claude")).toBeUndefined();
  });

  it("names the right hooked tools per host in the session hint", async () => {
    const { protocolHint } = await import("../src/hooks.js");
    expect(protocolHint("claude")).toContain("Edit, Write");
    expect(protocolHint("gemini")).toContain("write_file and replace");
    expect(protocolHint("codex")).toContain("apply_patch");
    expect(protocolHint("claude")).not.toContain("apply_patch");
  });

  it("tells agents not to auto-create handovers at session start when auto_handover is off", async () => {
    const { protocolHint, sessionStart } = await import("../src/hooks.js");
    expect(protocolHint("antigravity", "off")).toContain("Automatic handovers are OFF (manual mode)");
    expect(protocolHint("antigravity", "off")).not.toContain("records a draft itself");
    store.setConfig({ auto_handover: "off" });
    const out = sessionStart("antigravity", { cwd: root }, "antigravity");
    expect(out).toContain("Automatic handovers are OFF (manual mode)");
    expect(out).not.toContain("records a draft itself");
  });
});

describe("one shared live dashboard", () => {
  it("re-renders on any agent's write once opened, and only then", async () => {
    const { dashboardPath, writeDashboard } = await import("../src/dashboard.js");
    store.addNote("claude", { text: "before" });
    expect(fs.existsSync(dashboardPath(store))).toBe(false); // never opened: no file appears
    writeDashboard(store);
    store.addNote("gemini", { text: "written by gemini" });
    const html = fs.readFileSync(dashboardPath(store), "utf8");
    expect(html).toContain("written by gemini");
    expect(html).toContain('data-refresh="5"');
  });

  it("a second open within a minute does not launch another tab", async () => {
    const { openDashboardOnce, writeDashboard } = await import("../src/dashboard.js");
    const opened: string[] = [];
    const file = writeDashboard(store);
    expect(openDashboardOnce(store, file, false, (f) => opened.push(f))).toBe(true);
    expect(openDashboardOnce(store, file, false, (f) => opened.push(f))).toBe(false);
    expect(openDashboardOnce(store, file, true, (f) => opened.push(f))).toBe(true);
    expect(opened).toEqual([file, file]);
  });

  it("every worktree points at the same dashboard file", async () => {
    const { dashboardPath } = await import("../src/dashboard.js");
    const other = new Store(root, undefined, path.join(root, "..", "elsewhere"));
    expect(dashboardPath(other)).toBe(dashboardPath(store));
  });
});

describe("antigravity adapter", () => {
  const call = (agent: string, file: string) => ({
    workspacePaths: [root],
    conversationId: "c1",
    toolCall: { name: "replace_file_content", args: { TargetFile: path.join(root, file) } },
  });

  it("always answers with a decision: allow when free, deny when locked", async () => {
    const { preToolUse } = await import("../src/hooks.js");
    expect(JSON.parse(preToolUse("antigravity", call("antigravity", "src/a.ts"), "antigravity")!)).toEqual({ decision: "allow" });
    expect(store.locks()[0]).toMatchObject({ path: "src/a.ts", agent: "antigravity", auto: true });
    const out = JSON.parse(preToolUse("claude-code", call("claude", "src/a.ts"), "antigravity")!);
    expect(out.decision).toBe("deny");
    expect(out.reason).toContain("antigravity");
    setConfig({ lock_mode: "ask" });
    expect(JSON.parse(preToolUse("claude-code", call("claude", "src/a.ts"), "antigravity")!).decision).toBe("ask");
  });

  it("allows everything in projects without shift", async () => {
    const { preToolUse } = await import("../src/hooks.js");
    const bare = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shift-agy-")));
    const out = preToolUse("antigravity", { workspacePaths: [bare], toolCall: { name: "write_to_file", args: { TargetFile: path.join(bare, "x") } } }, "antigravity");
    expect(JSON.parse(out!)).toEqual({ decision: "allow" });
  });

  it("injects session context as a system step", async () => {
    const { sessionStart } = await import("../src/hooks.js");
    const out = JSON.parse(sessionStart("antigravity", { workspacePaths: [root] }, "antigravity")!);
    expect(out.injectSteps[0].systemMessage.systemMessage).toContain("write_to_file");
  });

  it("prints a hooks.json block keyed by hook name with absolute node", async () => {
    const { hooksConfig } = await import("../src/hooksconfig.js");
    const cfg = JSON.parse(hooksConfig("antigravity", "/opt/shift/dist/shiftctl.mjs"));
    expect(cfg.shift.PreToolUse[0].matcher).toContain("write_to_file");
    expect(cfg.shift.SessionStart[0].command).toContain(process.execPath);
  });

  it("maps antigravity client names", async () => {
    const { normalizeAgent } = await import("../src/identity.js");
    expect(normalizeAgent("antigravity-cli")).toBe("antigravity");
  });
});

describe("MCP roots fallback", () => {
  it("uses the client's workspace root when started outside a project", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { ListRootsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const { createServer } = await import("../src/mcp.js");
    const nowhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shift-nowhere-")));
    const server = createServer(new Store(nowhere), "gemini-app", { rootsFallback: true });
    const client = new Client({ name: "desktop-app", version: "1" }, { capabilities: { roots: {} } });
    client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: `file://${root}`, name: "app" }] }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const r = await client.callTool({ name: "shift_status", arguments: {} });
    expect((r.content as Array<{ text: string }>)[0].text).toContain(`root ${root}`);
    await client.close();
  });
});

describe("dashboard agents", () => {
  it("names the active agents and lists heartbeat-only agents, active first", async () => {
    const { renderDashboard } = await import("../src/dashboard.js");
    store.touch("claude", 0);
    store.touch("antigravity", 0);
    store.createHandover("codex", { goal: "old work" }); // codex: handovers but no heartbeat
    const html = renderDashboard(store);
    const card = html.slice(html.indexOf("active agents"), html.indexOf("active agents") + 400);
    expect(card).toContain("claude");
    expect(card).toContain("antigravity");
    expect(html).toMatch(/<td><span class="sq on"><\/span>(claude|antigravity)<\/td><td class="st"><span class="tag active">active/);
    expect(html).toMatch(/<tr data-seen="[^"]+"><td><span class="sq on"><\/span>claude/);
    expect(html.indexOf(">antigravity</td>")).toBeLessThan(html.indexOf(">codex</td>"));
  });
});

describe("dashboard follows heartbeats", () => {
  it("a heartbeat re-renders an opened dashboard with the new agent", async () => {
    const { dashboardPath, writeDashboard } = await import("../src/dashboard.js");
    writeDashboard(store);
    expect(fs.readFileSync(dashboardPath(store), "utf8")).not.toContain(">codex<");
    store.touch("codex", 0);
    const html = fs.readFileSync(dashboardPath(store), "utf8");
    expect(html).toContain('data-seen="');
    expect(html).toContain("codex");
  });
});

describe("several sessions of the same AI", () => {
  it("recognizes agent host processes, never our own launcher", async () => {
    const { hostOf } = await import("../src/identity.js");
    expect(hostOf("claude")).toBe("claude");
    expect(hostOf("/Users/me/.local/bin/codex --yolo")).toBe("codex");
    expect(hostOf("node /usr/local/lib/node_modules/@google/gemini-cli/bin/gemini")).toBe("gemini");
    expect(hostOf("/Users/me/.local/bin/agy")).toBe("agy");
    expect(hostOf("node /Users/me/.claude/plugins/marketplaces/shift/dist/shiftctl.mjs mcp")).toBeUndefined();
    expect(hostOf("sh /Users/me/.claude/plugins/marketplaces/shift/antigravity/scripts/shift mcp")).toBeUndefined();
    expect(hostOf("/bin/zsh -c source x")).toBeUndefined();
  });

  it("two Claude sessions lock against each other, not against themselves", () => {
    expect(store.claim("claude#100", ["src/a.ts"], "editing").claimed).toHaveLength(1);
    expect(store.conflicts("claude#100", ["src/a.ts"])).toHaveLength(0);
    expect(store.conflicts("claude#200", ["src/a.ts"])).toHaveLength(1);
    expect(store.claim("claude#200", ["src/a.ts"], "x").conflicts).toHaveLength(1);
    store.claim("claude#200", ["src/b.ts"], "editing");
    expect(store.release("claude#100").map((l) => l.path)).toEqual(["src/a.ts"]);
    expect(store.locks().map((l) => l.agent)).toEqual(["claude#200"]);
  });

  it("a lock without a session (older versions, Windows) belongs to every session of that agent", () => {
    store.claim("claude", ["src/a.ts"], "legacy");
    expect(store.conflicts("claude#100", ["src/a.ts"])).toHaveLength(0);
    expect(store.conflicts("codex#300", ["src/a.ts"])).toHaveLength(1);
  });

  it("one Claude session can hand over to another and get reviewed by it", () => {
    const h = store.createHandover("claude#100", { goal: "g", done: [{ text: "x" }] });
    expect(store.getHandover(h.id)).toMatchObject({ from: "claude", from_instance: "100" });
    expect(store.pendingFor("claude#100")).toEqual([]);
    expect(store.pendingFor("claude#200").map((x) => x.id)).toEqual([h.id]);
    expect(() => store.ackHandover("claude#100", h.id)).toThrow(/own/);
    expect(store.ackHandover("claude#200", h.id)).toMatchObject({ acked_by: "claude", acked_instance: "200" });
    expect(store.reviewHandover("claude#200", h.id, { verdicts: [{ claim: 0, verdict: "confirmed" }], summary: "" }).reviewer).toBe("claude");
  });

  it("labels sessions only when there are several using compact session ids", async () => {
    const { actorLabels } = await import("../src/identity.js");
    const l = actorLabels(["claude#200", "claude#100", "claude#abc12345", "codex#5"]);
    expect([l.get("claude#100"), l.get("claude#200"), l.get("claude#abc12345"), l.get("codex#5")]).toEqual([
      "claude #100",
      "claude #200",
      "claude #12345",
      "codex",
    ]);
  });

  it("hooks pick up the session from the host process (SHIFT_INSTANCE here) and the dashboard shows both", async () => {
    const { preToolUse } = await import("../src/hooks.js");
    const { renderDashboard } = await import("../src/dashboard.js");
    const edit = (inst: string) => {
      process.env.SHIFT_INSTANCE = inst;
      try {
        return preToolUse("claude-code", { cwd: root, tool_name: "Edit", tool_input: { file_path: path.join(root, "src/a.ts") } });
      } finally {
        process.env.SHIFT_INSTANCE = "";
      }
    };
    expect(edit("100")).toBeUndefined();
    const out = JSON.parse(edit("200")!);
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("claude (another session)");
    const html = renderDashboard(store);
    expect(html).toContain("claude #100");
    expect(html).toContain("claude #200");
  });
});

describe("heartbeats at turn boundaries", () => {
  it("heartbeat marks the session alive and re-renders an open dashboard; silent elsewhere", async () => {
    const { heartbeat, stop } = await import("../src/hooks.js");
    const { writeDashboard, dashboardPath } = await import("../src/dashboard.js");
    writeDashboard(store);
    expect(heartbeat("codex", { cwd: root })).toBeUndefined();
    expect(store.presence().codex).toBeDefined();
    expect(fs.readFileSync(dashboardPath(store), "utf8")).toContain("codex");
    heartbeat("antigravity", { workspacePaths: [root] });
    expect(store.presence().antigravity).toBeDefined();
    stop("claude-code", { cwd: root });
    expect(store.presence().claude).toBeDefined();
    const bare = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shift-hb-")));
    expect(heartbeat("codex", { cwd: bare })).toBeUndefined();
    expect(fs.existsSync(path.join(bare, ".shift"))).toBe(false);
  });

  it("every host config wires a heartbeat", async () => {
    const { hooksConfig } = await import("../src/hooksconfig.js");
    expect(JSON.parse(hooksConfig("codex", "/x")).hooks.UserPromptSubmit[0].hooks[0].command).toContain("hook heartbeat");
    expect(JSON.parse(hooksConfig("gemini", "/x")).hooks.BeforeAgent[0].hooks[0].command).toContain("hook heartbeat");
    expect(JSON.parse(hooksConfig("antigravity", "/x")).shift.PreInvocation[0].command).toContain("hook heartbeat");
  });
});

describe("upgrade from untagged presence", () => {
  it("one session is not shown twice after upgrading; the old record is retired on the next heartbeat", async () => {
    const { renderDashboard } = await import("../src/dashboard.js");
    fs.writeFileSync(path.join(root, ".shift/presence.json"), JSON.stringify({ claude: { last_seen: new Date().toISOString() } }));
    store.setPresence("claude#7821", { last_seen: new Date().toISOString() });
    expect(Object.keys(store.sessions())).toEqual(["claude#7821"]);
    const html = renderDashboard(store);
    expect(html).not.toContain("claude #1");
    expect(html).not.toContain("claude #2");
    store.touch("claude#7821", 0);
    expect(Object.keys(store.presence())).toEqual(["claude#7821"]);
  });
});

describe("labels with untagged records", () => {
  it("an old untagged lock does not turn one session into a tagged label", async () => {
    const { actorLabels } = await import("../src/identity.js");
    const l = actorLabels(["claude", "claude#7821"]);
    expect([l.get("claude"), l.get("claude#7821")]).toEqual(["claude", "claude"]);
    expect(actorLabels(["claude#100", "claude#7821", "claude"]).get("claude#7821")).toBe("claude #7821");
  });
});

describe("default-all handovers and session liveness", () => {
  it("defaults handover target to all so any other agent sees and can verify it", () => {
    const h = store.createHandover("antigravity#1001", { goal: "g", done: [{ text: "x" }] });
    expect(h.to).toBe("all");
    expect(store.pendingFor("codex").map((x) => x.id)).toEqual([h.id]);
    expect(store.pendingFor("claude").map((x) => x.id)).toEqual([h.id]);
  });

  it("ended or dead-PID sessions drop out of activeAgents, release auto locks, and render data-dead on the dashboard", async () => {
    const { renderDashboard } = await import("../src/dashboard.js");
    const now = new Date().toISOString();
    store.setPresence("antigravity#1001", { last_seen: now, host_pid: 999_999 });
    store.setPresence("antigravity#1002", { last_seen: now, host_pid: process.pid });
    store.setPresence("claude#1003", { last_seen: now });
    store.endSession("claude#1003");
    store.claim("antigravity#1001", ["src/dead.ts"], "editing (auto)", 30, { auto: true });

    expect(store.activeAgents().map((a) => a.agent)).toEqual(["antigravity#1002"]);
    expect(store.locks()).toEqual([]);

    const html = renderDashboard(store);
    expect(html).toContain('data-dead="1"');
  });
});
