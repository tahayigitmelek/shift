import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";

export interface GitInfo {
  branch?: string;
  /** Path of the linked worktree the work was done in, when not the main one. */
  worktree?: string;
  /** `git log --oneline base..head`, newest first, at most 30. */
  commits?: string[];
  head?: string;
  base?: string;
  dirty: boolean;
  files: string[];
  /** Uncommitted deletions, listed separately so a reviewer notices them. */
  deleted?: string[];
  /** Identity of the working-tree state (HEAD + status + diff); equal fingerprints = nothing new. */
  fingerprint?: string;
}

function git(cwd: string, args: string[], raw = false): string | undefined {
  try {
    const out = execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    // porcelain status lines start with a space for unstaged changes: only trim the end there
    return raw ? out.replace(/\s+$/, "") : out.trim();
  } catch {
    return undefined;
  }
}

export function gitToplevel(cwd: string): string | undefined {
  return git(cwd, ["rev-parse", "--show-toplevel"]);
}

/** Top of the main worktree, also when `cwd` is inside a linked worktree. */
export function gitMainWorktree(cwd: string): string | undefined {
  const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common) return undefined;
  return path.basename(common) === ".git" ? path.dirname(common) : gitToplevel(cwd);
}

export function gitBranch(cwd: string): string | undefined {
  return git(cwd, ["symbolic-ref", "--short", "HEAD"]) ?? git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

export function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/**
 * Fingerprint of the working tree: changes whenever a commit lands, a file is added, modified or
 * deleted, or a modified file changes again. Undefined outside git.
 */
export function gitFingerprint(cwd: string): string | undefined {
  if (git(cwd, ["rev-parse", "--is-inside-work-tree"]) !== "true") return undefined;
  const parts = [
    git(cwd, ["rev-parse", "HEAD"]) ?? "no-head",
    // .shift/ is shift's own bookkeeping: writing a handover must not count as a project change
    git(cwd, ["status", "--porcelain", "--untracked-files=all", "--", ".", ":(exclude).shift"]) ?? "",
    git(cwd, ["diff", "HEAD", "--", ".", ":(exclude).shift"]) ?? git(cwd, ["diff"]) ?? "",
  ];
  return crypto.createHash("sha1").update(parts.join("\0")).digest("hex").slice(0, 16);
}

/** Git state of the repo; `base` is the HEAD recorded by the previous handover, if any. */
export function gitInfo(cwd: string, base?: string): GitInfo | undefined {
  if (git(cwd, ["rev-parse", "--is-inside-work-tree"]) !== "true") return undefined;
  const head = git(cwd, ["rev-parse", "HEAD"]);
  // symbolic-ref also works in a repo without commits; rev-parse covers detached HEAD
  const branch = gitBranch(cwd);
  const porcelain = git(cwd, ["status", "--porcelain", "--untracked-files=all"], true) ?? "";
  const uncommitted = porcelain
    .split("\n")
    .filter(Boolean)
    .map((l) => l.slice(3).replace(/^.* -> /, "").replace(/^"|"$/g, ""))
    .filter((f) => !f.startsWith(".shift/"));
  let committed: string[] = [];
  let commits: string[] = [];
  if (base && head && base !== head && git(cwd, ["cat-file", "-e", `${base}^{commit}`]) !== undefined) {
    committed = (git(cwd, ["diff", "--name-only", `${base}..${head}`]) ?? "").split("\n").filter(Boolean);
    commits = (git(cwd, ["log", "--oneline", "--no-decorate", "-n", "30", `${base}..${head}`]) ?? "").split("\n").filter(Boolean);
  }
  const files = [...new Set([...committed, ...uncommitted])].filter((f) => !f.startsWith(".shift/")).sort();
  const deleted = porcelain
    .split("\n")
    .filter((l) => /^( D|D |DD)/.test(l))
    .map((l) => l.slice(3).replace(/^"|"$/g, ""))
    .filter((f) => !f.startsWith(".shift/"));
  const top = gitToplevel(cwd);
  const main = gitMainWorktree(cwd);
  return {
    branch,
    ...(top && main && top !== main ? { worktree: top } : {}),
    head,
    base: base && base !== head ? base : undefined,
    dirty: uncommitted.length > 0,
    files,
    ...(commits.length ? { commits } : {}),
    ...(deleted.length ? { deleted } : {}),
    fingerprint: gitFingerprint(cwd),
  };
}
