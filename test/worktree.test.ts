import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { preToolUse } from "../src/hooks.js";
import { findRoot, openStore, Store } from "../src/store.js";
import { addWorktree, listWorktrees, removeWorktree } from "../src/worktree.js";

let root: string;
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });

beforeEach(() => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shift-wt-")));
  root = path.join(parent, "app");
  fs.mkdirSync(root);
  sh(root, "init", "-q", "-b", "main");
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  fs.writeFileSync(path.join(root, "a.txt"), "a");
  sh(root, "add", ".");
  sh(root, "commit", "-qm", "init");
  new Store(root).init();
});

describe("worktree mode", () => {
  it("creates worktrees next to the repo that share .shift/", () => {
    const main = new Store(root);
    const wt = addWorktree(main, "human", "codex");
    expect(wt.path).toBe(path.join(path.dirname(root), "app.worktrees", "codex"));
    expect(findRoot(wt.path)).toBe(root);
    const s = openStore(wt.path);
    expect(s.root).toBe(root);
    expect(s.work).toBe(wt.path);
    expect(listWorktrees(main).map((w) => [w.branch, w.main])).toEqual([
      ["main", true],
      ["shift/codex", false],
    ]);
    expect(() => addWorktree(main, "human", "../evil")).toThrow(/invalid/);
  });

  it("handover from a worktree records its branch, worktree, commits and files", () => {
    const wt = addWorktree(new Store(root), "human", "codex");
    const s = openStore(wt.path);
    s.createHandover("codex", { goal: "start" });
    fs.writeFileSync(path.join(wt.path, "b.txt"), "b");
    sh(wt.path, "add", "b.txt");
    sh(wt.path, "commit", "-qm", "add b");
    // a handover on main in between must not become the base for the worktree branch
    fs.writeFileSync(path.join(root, "m.txt"), "m");
    sh(root, "add", "m.txt");
    sh(root, "commit", "-qm", "main work");
    new Store(root).createHandover("claude", { goal: "main" });
    const h = s.createHandover("codex", { goal: "b" });
    expect(h.git).toMatchObject({ branch: "shift/codex", worktree: wt.path, files: ["b.txt"] });
    expect(h.git?.commits).toHaveLength(1);
    expect(h.git?.commits?.[0]).toMatch(/add b$/);
  });

  it("locks are per worktree", () => {
    const wt = addWorktree(new Store(root), "human", "codex");
    const main = openStore(root);
    const inWt = openStore(wt.path);
    main.claim("claude", ["a.txt"], "editing");
    expect(inWt.conflicts("codex", ["a.txt"])).toEqual([]);
    expect(main.conflicts("codex", ["a.txt"])).toHaveLength(1);
    expect(inWt.claim("codex", ["a.txt"], "editing").claimed[0].worktree).toBe(wt.path);
    // edit hook inside the worktree: auto-claims there, no clash with main's lock
    expect(preToolUse("codex", { cwd: wt.path, tool_name: "Edit", tool_input: { file_path: path.join(wt.path, "x.txt") } })).toBeUndefined();
    const out = preToolUse("gemini", { cwd: wt.path, tool_name: "Edit", tool_input: { file_path: path.join(wt.path, "a.txt") } });
    expect(JSON.parse(out!).hookSpecificOutput.permissionDecisionReason).toContain("codex");
  });

  it("remove keeps the branch", () => {
    const main = new Store(root);
    const wt = addWorktree(main, "human", "tmp");
    removeWorktree(main, "human", "tmp");
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(execFileSync("git", ["branch", "--list", "shift/tmp"], { cwd: root, encoding: "utf8" })).toContain("shift/tmp");
  });
});
