import { spawnSync } from "node:child_process";
import type { ClaimVerdict, Handover } from "./types.js";

export interface CheckResult {
  claim: number;
  text: string;
  cmd?: string;
  ran: boolean;
  exit?: number | null;
  output?: string;
  /** Why the command was not run. */
  skipped?: string;
}

// Anything that could chain, substitute or redirect: an allowlisted prefix must not smuggle more in.
const SHELL_META = /[;&|`$<>(){}\n\r\\]/;

/** True when `cmd` is exactly an allowed prefix or that prefix followed by plain arguments. */
export function isAllowed(cmd: string, allow: string[]): boolean {
  const c = cmd.trim();
  if (!c || SHELL_META.test(c)) return false;
  return allow.some((p) => {
    const prefix = p.trim();
    return !!prefix && (c === prefix || c.startsWith(prefix + " "));
  });
}

const tail = (s: string, n = 1500) => (s.length > n ? "…" + s.slice(-n) : s);

/**
 * Run the `cmd` of each claim in `root`.
 * mode "allowlist": only commands passing isAllowed run; "all": every command runs (a human approved).
 */
export function runChecks(
  h: Handover,
  root: string,
  opts: { mode: "allowlist" | "all"; allow: string[]; timeoutSeconds: number },
): CheckResult[] {
  return h.done.map((c, i): CheckResult => {
    const base = { claim: i, text: c.text, cmd: c.cmd };
    if (!c.cmd) return { ...base, ran: false, skipped: "no command" };
    if (opts.mode === "allowlist" && !isAllowed(c.cmd, opts.allow))
      return { ...base, ran: false, skipped: "not in verify_allow; run it yourself with your own shell tool" };
    const r = spawnSync(c.cmd, {
      cwd: root,
      shell: true,
      encoding: "utf8",
      timeout: opts.timeoutSeconds * 1000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, CI: process.env.CI ?? "1" },
    });
    const output = tail(`${r.stdout ?? ""}${r.stderr ?? ""}`.trim());
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT")
      return { ...base, ran: true, exit: null, output: `timed out after ${opts.timeoutSeconds}s\n${output}` };
    return { ...base, ran: true, exit: r.status, output };
  });
}

/** Turn check results into review verdicts: exit 0 confirmed, failure disputed, not run unverified. */
export function verdictsFrom(results: CheckResult[]): ClaimVerdict[] {
  return results.map((r) => {
    if (!r.ran) return { claim: r.claim, verdict: "unverified", note: r.cmd ? `not run: ${r.skipped}` : "no command to run" };
    if (r.exit === 0) return { claim: r.claim, verdict: "confirmed", note: `\`${r.cmd}\` exited 0` };
    const last = r.output?.split("\n").filter(Boolean).slice(-3).join(" | ") ?? "";
    return { claim: r.claim, verdict: "disputed", note: `\`${r.cmd}\` ${r.exit === null ? "timed out" : `exited ${r.exit}`}${last ? `: ${last}` : ""}` };
  });
}

export function renderChecks(results: CheckResult[]): string {
  return results
    .map((r) => {
      const head = `${r.claim}. ${r.text}`;
      if (!r.cmd) return `${head}\n   - no command`;
      if (!r.ran) return `${head}\n   - NOT RUN \`${r.cmd}\`: ${r.skipped}`;
      const status = r.exit === 0 ? "PASS" : r.exit === null ? "TIMEOUT" : `FAIL (exit ${r.exit})`;
      return `${head}\n   - ${status} \`${r.cmd}\`${r.output ? `\n\`\`\`\n${r.output}\n\`\`\`` : ""}`;
    })
    .join("\n");
}
