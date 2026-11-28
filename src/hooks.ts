import fs from "node:fs";
import path from "node:path";
import { resolveAgent } from "./identity.js";
import { openStore } from "./store.js";
import { statusText } from "./summary.js";

export type HookFormat = "claude" | "gemini" | "codex";

/** File paths a codex apply_patch call touches, from its patch text. */
export function patchPaths(patch: string): string[] {
  const re = /^\*\*\* (?:Update File|Add File|Delete File|Move to): (.+)$/gm;
  return [...patch.matchAll(re)].map((m) => m[1].trim());
}

/** Target files of an edit tool call, across hosts. */
function targetsOf(input: HookInput): string[] {
  const ti = input.tool_input ?? {};
  const direct = [ti.file_path, ti.notebook_path, ti.path].filter((v): v is string => typeof v === "string" && v.length > 0);
  if (direct.length) return direct;
  if (typeof ti.command === "string" && (input.tool_name === "apply_patch" || ti.command.includes("*** Begin Patch")))
    return patchPaths(ti.command);
  return [];
}

interface HookInput {
  cwd?: string;
  stop_hook_active?: boolean;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
}

function readStdin(): HookInput {
  try {
    const raw = fs.readFileSync(0, "utf8");
    return raw.trim() ? (JSON.parse(raw) as HookInput) : {};
  } catch {
    return {};
  }
}

const PROTOCOL_HINT =
  "This project uses shift for multi-agent handovers (MCP tools shift_*). " +
  "Before working on a pending handover: shift_handover_ack, then verify its claims and shift_review. " +
  "Files you edit are locked for you automatically while you work; to reserve a whole area up front, shift_claim it. " +
  "Before you stop: shift_handover_create with checkable claims and evidence. " +
  "Record decisions with shift_note kind=decision.";

/** SessionStart: inject what is waiting for this agent. Silent when shift is not set up. */
export function sessionStart(agentName: string | undefined, input: HookInput = readStdin(), format: HookFormat = "claude"): string | undefined {
  const store = openStore(input.cwd ?? process.cwd());
  if (!store.initialized) return undefined;
  const agent = resolveAgent(agentName);
  store.touch(agent, 0);
  const context = `${PROTOCOL_HINT}\n\n${statusText(store, agent)}`;
  // Gemini reads hookSpecificOutput.additionalContext; Claude Code and Codex also want hookEventName
  return JSON.stringify(
    format === "gemini"
      ? { hookSpecificOutput: { additionalContext: context } }
      : { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } },
  );
}

/**
 * PreToolUse on edit tools: block or ask when the target path is locked by another agent;
 * otherwise, with auto_claim on, lock (or renew) the file for this agent.
 */
export function preToolUse(agentName: string | undefined, input: HookInput = readStdin(), format: HookFormat = "claude"): string | undefined {
  const raw = targetsOf(input);
  if (!raw.length) return undefined;
  const cwd = input.cwd ?? process.cwd();
  const store = openStore(cwd);
  if (!store.initialized) return undefined;
  const cfg = store.config();
  const mode = cfg.lock_mode;
  if (mode === "off") return undefined;
  // only paths inside this worktree and outside .shift/ are lockable
  const targets = raw
    .map((t) => path.resolve(cwd, t))
    .filter((abs) => !path.relative(store.work, abs).startsWith("..") && path.relative(store.dir, abs).split(path.sep)[0] === "..");
  if (!targets.length) return undefined;
  const agent = resolveAgent(agentName);
  store.touch(agent);
  const conflicts = store.conflicts(agent, targets);
  if (!conflicts.length) {
    if (cfg.auto_claim) store.claim(agent, targets, "editing (auto)", cfg.auto_claim_ttl_minutes, { auto: true });
    return undefined;
  }
  const rels = targets.map((t) => path.relative(store.work, t)).join(", ");
  const reason =
    `shift: ${rels} ${targets.length > 1 ? "overlap paths" : "is"} locked by ` +
    conflicts.map((l) => `${l.agent} (${l.path}: ${l.reason}, until ${l.expires})`).join("; ") +
    `. Coordinate with shift_note to=${conflicts[0].agent}, or wait for shift_release.`;
  if (format === "gemini") return JSON.stringify({ decision: "deny", reason });
  // Codex does not support "ask" yet: treat it as deny there
  const decision = format === "codex" ? "deny" : mode;
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason },
  });
}

/** SessionEnd: drop the locks the edit hook took for this agent. Explicit claims stay. */
export function sessionEnd(agentName: string | undefined, input: HookInput = readStdin()): string | undefined {
  const store = openStore(input.cwd ?? process.cwd());
  if (store.initialized) store.release(resolveAgent(agentName), undefined, { autoOnly: true });
  return undefined;
}

/**
 * Stop (opt-in via remind_handover): when the agent still holds auto locks, it edited files and has
 * not written a handover since. Ask it once per remind_interval_minutes to write one if it is done.
 */
export function stop(agentName: string | undefined, input: HookInput = readStdin()): string | undefined {
  if (input.stop_hook_active) return undefined; // we already blocked once in this turn
  const store = openStore(input.cwd ?? process.cwd());
  if (!store.initialized) return undefined;
  const cfg = store.config();
  if (!cfg.remind_handover) return undefined;
  const agent = resolveAgent(agentName);
  const edited = store.locks().filter((l) => l.agent === agent && l.auto);
  if (!edited.length) return undefined;
  const last = store.presence()[agent]?.reminded_at;
  if (last && Date.now() - Date.parse(last) < cfg.remind_interval_minutes * 60_000) return undefined;
  store.markReminded(agent);
  const files = edited.map((l) => l.path);
  const reason =
    `shift: you edited ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""} without a handover. ` +
    "If this piece of work is finished or you are stopping, write one now with shift_handover_create (checkable claims with evidence). " +
    "If you are only pausing for the user mid-task, say so in one line and stop.";
  return JSON.stringify({ decision: "block", reason });
}
