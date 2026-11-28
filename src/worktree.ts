import fs from "node:fs";
import path from "node:path";
import { runGit } from "./git.js";
import type { Store } from "./store.js";

export interface Worktree {
  path: string;
  branch?: string;
  head?: string;
  main: boolean;
}

/** Directory that holds shift-managed worktrees: worktree_dir, with {repo} = project folder name. */
export function worktreeBase(store: Store): string {
  const pattern = store.config().worktree_dir.replace(/\{repo\}/g, path.basename(store.root));
  return path.resolve(store.root, pattern);
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function listWorktrees(store: Store): Worktree[] {
  const out = runGit(store.root, ["worktree", "list", "--porcelain"]);
  return out
    .split("\n\n")
    .filter(Boolean)
    .map((block, i) => {
      const get = (k: string) => block.split("\n").find((l) => l.startsWith(k + " "))?.slice(k.length + 1);
      return {
        path: get("worktree")!,
        branch: get("branch")?.replace(/^refs\/heads\//, ""),
        head: get("HEAD"),
        main: i === 0,
      };
    });
}

/** Create a worktree on a new branch shift/<name>, starting from `base` (default: current HEAD). */
export function addWorktree(store: Store, agent: string, name: string, base?: string): Worktree {
  if (!NAME.test(name)) throw new Error(`shift: invalid worktree name "${name}" (letters, digits, . _ -)`);
  const dir = path.join(worktreeBase(store), name);
  if (fs.existsSync(dir)) throw new Error(`shift: ${dir} already exists`);
  const branch = `shift/${name}`;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  runGit(store.root, ["worktree", "add", "-b", branch, dir, ...(base ? [base] : [])]);
  store.init();
  store.log(agent, "worktree.add", `${name} on ${branch}`);
  return { path: dir, branch, main: false };
}

/** Remove a shift worktree. The branch is kept so its work can still be merged. */
export function removeWorktree(store: Store, agent: string, name: string, force = false): string {
  if (!NAME.test(name)) throw new Error(`shift: invalid worktree name "${name}"`);
  const dir = path.join(worktreeBase(store), name);
  runGit(store.root, ["worktree", "remove", ...(force ? ["--force"] : []), dir]);
  store.log(agent, "worktree.remove", name);
  return dir;
}
