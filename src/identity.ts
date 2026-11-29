import { execFileSync } from "node:child_process";
import path from "node:path";

const KNOWN: Array<[RegExp, string]> = [
  [/claude/, "claude"],
  [/codex/, "codex"],
  [/antigravity|\bagy\b/, "antigravity"],
  [/gemini/, "gemini"],
  [/cursor/, "cursor"],
  [/copilot/, "copilot"],
  [/windsurf|codeium/, "windsurf"],
  [/cline/, "cline"],
  [/zed/, "zed"],
];

/** Turn an MCP client name ("claude-code", "codex-mcp-client") into a short agent id. */
export function normalizeAgent(name: string): string {
  const lower = name.trim().toLowerCase();
  for (const [re, id] of KNOWN) if (re.test(lower)) return id;
  const slug = lower
    .replace(/[-_ ]?(mcp[-_ ]?client|client|cli)$/g, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "unknown";
}

/** SHIFT_AGENT env wins (lets two instances of the same AI run side by side), then the given name. */
export function resolveAgent(name?: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.SHIFT_AGENT?.trim();
  if (fromEnv) return fromEnv;
  if (name && name.trim()) return normalizeAgent(name);
  return "unknown";
}

/*
 * Instances: several sessions of the same AI (two Claude Code windows, two agy terminals) share an
 * agent name but must not share locks or count as one agent. The MCP server and the hooks of one
 * session run under the same host process, so the nearest host ancestor's PID is a stable,
 * per-session instance id that both sides find independently.
 */

const HOSTS = new Set(["claude", "codex", "agy", "antigravity", "gemini", "cursor", "windsurf", "zed", "code", "cline"]);
const RUNTIMES = new Set(["node", "bun", "deno", "python", "python3"]);

/** Host name for a process command line, or undefined if it is not an agent host. */
export function hostOf(command: string): string | undefined {
  if (/shiftctl|scripts\/shift\b/.test(command)) return undefined; // our own launcher / bundle
  const argv = command.trim().split(/\s+/);
  let exe = path.basename(argv[0] ?? "").replace(/^-/, "").toLowerCase();
  if (RUNTIMES.has(exe)) exe = path.basename(argv[1] ?? "").replace(/\.(m?js|cjs|ts|py)$/, "").toLowerCase();
  return HOSTS.has(exe) ? exe : undefined;
}

let cachedInstance: string | null | undefined;

/** PID of the nearest agent host process above us, or undefined (no ps, Windows, unknown host). */
export function detectInstance(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.SHIFT_INSTANCE !== undefined) return env.SHIFT_INSTANCE || undefined;
  if (cachedInstance !== undefined) return cachedInstance ?? undefined;
  cachedInstance = null;
  if (process.platform === "win32") return undefined;
  let pid = process.ppid;
  for (let i = 0; i < 12 && pid > 1; i++) {
    let line: string;
    try {
      line = execFileSync("ps", ["-o", "ppid=,command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return undefined;
    }
    const m = /^(\d+)\s+(.*)$/.exec(line);
    if (!m) return undefined;
    if (hostOf(m[2])) {
      cachedInstance = String(pid);
      return cachedInstance;
    }
    pid = Number(m[1]);
  }
  return undefined;
}

/** OS PID of the detected host when `actor` came from `detectInstance` (never from `SHIFT_INSTANCE`). */
export function detectedHostPid(actor: string, env: NodeJS.ProcessEnv = process.env): number | undefined {
  if (env.SHIFT_INSTANCE !== undefined) return undefined;
  const inst = instanceOf(actor);
  if (!inst || !cachedInstance || inst !== cachedInstance || !/^\d+$/.test(inst)) return undefined;
  return Number(inst);
}

/** Whether a local OS process is still running. */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Actor id used for locks and presence: "claude#1471", or just "claude" without an instance. */
export function resolveActor(name?: string, env: NodeJS.ProcessEnv = process.env): string {
  const agent = resolveAgent(name, env);
  const inst = detectInstance(env);
  return inst ? `${agent}#${inst}` : agent;
}

export const agentOf = (actor: string) => actor.split("#")[0];
export const instanceOf = (actor: string): string | undefined => actor.split("#")[1];

/** Same session: same agent and, when both sides know it, the same instance. */
export function sameActor(agentA: string, instA: string | undefined, actorB: string): boolean {
  if (agentA !== agentOf(actorB)) return false;
  const instB = instanceOf(actorB);
  return !instA || !instB || instA === instB;
}

/** Short readable suffix from a session/instance id so labels stay compact. */
export function shortSession(inst: string): string {
  const clean = inst.replace(/[^a-zA-Z0-9]/g, "");
  if (!clean) return inst.slice(0, 5);
  return clean.length <= 6 ? clean : clean.slice(-5);
}

/**
 * Display labels for actor ids: "claude" when one session of that agent is known, or
 * "claude #<short-session-id>" when there are several.
 */
export function actorLabels(actors: string[]): Map<string, string> {
  const byAgent = new Map<string, string[]>();
  for (const a of new Set(actors)) byAgent.set(agentOf(a), [...(byAgent.get(agentOf(a)) ?? []), a]);
  const out = new Map<string, string>();
  for (const [agent, list] of byAgent) {
    // untagged records (older versions, no session detection) are not a separate session: they keep
    // the plain name and do not count towards the numbering
    const tagged = list.filter((a) => instanceOf(a));
    for (const a of list) if (!instanceOf(a)) out.set(a, agent);
    for (const a of tagged) {
      const inst = instanceOf(a)!;
      out.set(a, tagged.length > 1 ? `${agent} #${shortSession(inst)}` : agent);
    }
  }
  return out;
}

/** Who holds a lock, as seen by `viewer`: "codex", or "claude (another session)" for a sibling. */
export function ownerLabel(lockAgent: string, viewer: string): string {
  const name = agentOf(lockAgent);
  return name === agentOf(viewer) ? `${name} (another session)` : name;
}
