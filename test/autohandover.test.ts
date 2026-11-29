import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { beforeEach, describe, expect, it } from "vitest";
import { heartbeat, sessionEnd, turnEnd } from "../src/hooks.js";
import { Store } from "../src/store.js";

let root: string;
let store: Store;
const git = (...a: string[]) => execFileSync("git", a, { cwd: root, stdio: "ignore" });
const setConfig = (patch: object) =>
  fs.writeFileSync(path.join(root, ".shift/config.yml"), YAML.stringify({ ...store.config(), ...patch }));

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shift-auto-")));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(root, "keep.txt"), "k");
  fs.writeFileSync(path.join(root, "old.txt"), "o");
  git("add", ".");
  git("commit", "-qm", "init");
  store = new Store(root);
  store.init();
});

describe("automatic handovers at turn end", () => {
  it("does nothing while the project is unchanged", () => {
    expect(turnEnd("claude-code", { cwd: root }, "claude")).toBeUndefined();
    expect(store.listHandovers()).toEqual([]);
  });

  it("Claude: tells the agent to write one, naming deleted files, once per state", () => {
    fs.rmSync(path.join(root, "old.txt"));
    fs.writeFileSync(path.join(root, "new.txt"), "n");
    const out = JSON.parse(turnEnd("claude-code", { cwd: root }, "claude")!);
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("deleted: old.txt");
    expect(out.reason).toContain("Do not ask the user");
    // the forced continuation stops again without a handover: no loop, no second ask
    expect(turnEnd("claude-code", { cwd: root, stop_hook_active: true }, "claude")).toBeUndefined();
    expect(store.listHandovers()).toEqual([]);
  });

  it("once the agent hands over, the same state is quiet; writing .shift files is not a change", () => {
    fs.writeFileSync(path.join(root, "new.txt"), "n");
    store.createHandover("claude", { goal: "added new.txt", done: [{ text: "new.txt" }] });
    expect(turnEnd("claude-code", { cwd: root }, "claude")).toBeUndefined();
  });

  it("other hosts get a draft from git with the last prompt as goal", () => {
    heartbeat("codex", { cwd: root, prompt: "remove the legacy exporter" });
    fs.rmSync(path.join(root, "old.txt"));
    expect(turnEnd("codex", { cwd: root }, "codex")).toBeUndefined();
    const [h] = store.listHandovers();
    expect(h).toMatchObject({ from: "codex", auto: true, status: "open", goal: "Auto-recorded: remove the legacy exporter" });
    expect(h.git?.deleted).toEqual(["old.txt"]);
    expect(h.done).toEqual([]);
  });

  it("Antigravity takes the goal from lastUserInput", () => {
    fs.writeFileSync(path.join(root, "x.txt"), "x");
    turnEnd("antigravity", { workspacePaths: [root], lastUserInput: "add x" }, "antigravity");
    expect(store.listHandovers()[0].goal).toBe("Auto-recorded: add x");
  });

  it("a newer handover from the same session replaces its unclaimed draft", () => {
    setConfig({ handover_interval_minutes: 0 });
    fs.writeFileSync(path.join(root, "a.txt"), "a");
    turnEnd("codex", { cwd: root }, "codex");
    const first = store.listHandovers()[0];
    fs.writeFileSync(path.join(root, "b.txt"), "b");
    turnEnd("codex", { cwd: root }, "codex");
    const all = store.listHandovers();
    expect(all).toHaveLength(1);
    expect(all[0].id).not.toBe(first.id);
    expect(store.pendingFor("claude").map((h) => h.id)).toEqual([all[0].id]);
  });

  it("respects handover_interval_minutes, and session end records what is left", () => {
    store.createHandover("codex", { goal: "earlier" });
    fs.writeFileSync(path.join(root, "late.txt"), "l");
    expect(turnEnd("codex", { cwd: root }, "codex")).toBeUndefined();
    expect(store.listHandovers()).toHaveLength(1); // handed over minutes ago: left alone
    sessionEnd("codex", { cwd: root });
    const last = store.listHandovers().at(-1)!;
    expect(last.auto).toBe(true);
    expect(last.files).toContain("late.txt");
  });

  it("auto_handover off and non-git projects stay silent", () => {
    setConfig({ auto_handover: "off" });
    fs.writeFileSync(path.join(root, "z.txt"), "z");
    expect(turnEnd("claude-code", { cwd: root }, "claude")).toBeUndefined();
    sessionEnd("claude-code", { cwd: root });
    expect(store.listHandovers()).toEqual([]);
    const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shift-nogit-")));
    new Store(plain).init();
    expect(turnEnd("claude-code", { cwd: plain }, "claude")).toBeUndefined();
  });

  it("draft mode records instead of asking, even in Claude", () => {
    setConfig({ auto_handover: "draft" });
    fs.writeFileSync(path.join(root, "d.txt"), "d");
    expect(turnEnd("claude-code", { cwd: root }, "claude")).toBeUndefined();
    expect(store.listHandovers()[0].auto).toBe(true);
  });
});

describe("session baselines", () => {
  it("a session is not blamed for changes that were there before it started", async () => {
    const { sessionStart } = await import("../src/hooks.js");
    fs.writeFileSync(path.join(root, "preexisting.txt"), "p");
    sessionStart("codex", { cwd: root, source: "startup" }, "codex");
    expect(turnEnd("codex", { cwd: root }, "codex")).toBeUndefined();
    sessionEnd("codex", { cwd: root });
    expect(store.listHandovers()).toEqual([]);
  });

  it("compaction keeps the baseline, so earlier unhanded work is still caught", async () => {
    const { sessionStart } = await import("../src/hooks.js");
    sessionStart("codex", { cwd: root, source: "startup" }, "codex");
    fs.writeFileSync(path.join(root, "work.txt"), "w");
    sessionStart("codex", { cwd: root, source: "compact" }, "codex");
    turnEnd("codex", { cwd: root }, "codex");
    expect(store.listHandovers()[0]).toMatchObject({ auto: true });
  });
});

describe("parametric auto_handover & manual handover CLI", () => {
  it("SHIFT_AUTO_HANDOVER=off disables turnEnd and sessionEnd handovers", () => {
    fs.writeFileSync(path.join(root, "env-off.txt"), "x");
    const prev = process.env.SHIFT_AUTO_HANDOVER;
    process.env.SHIFT_AUTO_HANDOVER = "manual";
    try {
      expect(store.config().auto_handover).toBe("off");
      expect(turnEnd("claude-code", { cwd: root }, "claude")).toBeUndefined();
      sessionEnd("claude-code", { cwd: root });
      expect(store.listHandovers()).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.SHIFT_AUTO_HANDOVER;
      else process.env.SHIFT_AUTO_HANDOVER = prev;
    }
  });

  it("store.setConfig and CLI auto-handover / handover create manual handovers when auto is off", async () => {
    const { main } = await import("../src/cli.js");
    const prevRoot = process.env.SHIFT_ROOT;
    const prevEnv = process.env.SHIFT_AUTO_HANDOVER;
    delete process.env.SHIFT_AUTO_HANDOVER;
    process.env.SHIFT_ROOT = root;
    try {
      expect(await main(["auto-handover", "off"])).toBe(0);
      expect(store.config().auto_handover).toBe("off");

      fs.writeFileSync(path.join(root, "manual.txt"), "m");
      expect(turnEnd("codex", { cwd: root }, "codex")).toBeUndefined();
      expect(store.listHandovers()).toEqual([]);

      expect(
        await main([
          "handover",
          "Shipped parametric handover",
          "--to",
          "claude",
          "--done",
          "Added CLI toggle",
          "--next",
          "Review changes",
          "--agent",
          "codex",
        ]),
      ).toBe(0);

      const list = store.listHandovers();
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({
        from: "codex",
        to: "claude",
        goal: "Shipped parametric handover",
      });
      expect(list[0].auto).toBeUndefined();
      expect(list[0].done.map((c) => c.text)).toEqual(["Added CLI toggle"]);
      expect(list[0].next_steps).toEqual(["Review changes"]);

      expect(await main(["auto-handover", "auto"])).toBe(0);
      expect(store.config().auto_handover).toBe("ask");
    } finally {
      if (prevRoot === undefined) delete process.env.SHIFT_ROOT;
      else process.env.SHIFT_ROOT = prevRoot;
      if (prevEnv === undefined) delete process.env.SHIFT_AUTO_HANDOVER;
      else process.env.SHIFT_AUTO_HANDOVER = prevEnv;
    }
  });
});
