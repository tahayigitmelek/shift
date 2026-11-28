import fs from "node:fs";
import path from "node:path";
import { resolveAgent } from "./identity.js";
import { openStore } from "./store.js";
import { statusText } from "./summary.js";

export type HookFormat = "claude" | "gemini" | "codex" | "antigravity";

/** File paths a codex apply_patch call touches, from its patch text. */
export function patchPaths(patch: string): string[] {
  const re = /^\*\*\* (?:Update File|Add File|Delete File|Move to): (.+)$/gm;
  return [...patch.matchAll(re)].map((m) => m[1].trim());
}

/** Target files of an edit tool call, across hosts. */
function targetsOf(input: HookInput): string[] {
  const ti = input.tool_input ?? {};
  const direct = [ti.file_path, ti.notebook_path, ti.path, ti.TargetFile].filter((v): v is string => typeof v === "string" && v.length > 0);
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
  // Antigravity: camelCase payload, tool call nested, workspaces instead of cwd
  workspacePaths?: string[];
  toolCall?: { name?: string; args?: Record<string, unknown> };
}

/** Map host-specific payloads onto the common fields. */
function normalize(input: HookInput): HookInput {
  if (!input.toolCall && !input.workspacePaths) return input;
  return {
    ...input,
    cwd: input.cwd ?? input.workspacePaths?.[0],
    tool_name: input.tool_name ?? input.toolCall?.name,
    tool_input: input.tool_input ?? input.toolCall?.args,
  };
}

function readStdin(): HookInput {
  const raw = fs.readFileSync(0, "utf8");
  return raw.trim() ? (JSON.parse(raw) as HookInput) : {};
}

/** Edit tools each host's PreToolUse hook covers; anything else (shell writes) needs shift_claim. */
const HOOKED_EDIT_TOOLS: Record<HookFormat, string> = {
  claude: "Edit, Write, MultiEdit and NotebookEdit",
  antigravity: "write_to_file, replace_file_content and multi_replace_file_content",
  gemini: "write_file and replace",
  codex: "apply_patch",
};

export function protocolHint(format: HookFormat): string {
  return (
    "This project uses shift for multi-agent handovers (MCP tools shift_*). " +
    "Before working on a pending handover: shift_handover_ack, then verify its claims and shift_review. " +
    `Files you change with ${HOOKED_EDIT_TOOLS[format]} are locked for you automatically; call shift_claim before changing files any other way (for example through the shell). ` +
    "Before you stop: shift_handover_create with checkable claims and evidence. " +
    "Record decisions with shift_note kind=decision."
  );
}

/** SessionStart: inject what is waiting for this agent. Silent when shift is not set up. */
export function sessionStart(agentName: string | undefined, rawInput: HookInput = readStdin(), format: HookFormat = "claude"): string | undefined {
  const input = normalize(rawInput);
  const store = openStore(input.cwd ?? process.cwd());
  if (!store.initialized) return format === "antigravity" ? JSON.stringify({ injectSteps: [] }) : undefined;
  const agent = resolveAgent(agentName);
  store.touch(agent, 0);
  const context = `${protocolHint(format)}\n\n${statusText(store, agent)}`;
  // Gemini reads hookSpecificOutput.additionalContext; Claude Code and Codex also want hookEventName;
  // Antigravity injects steps into the conversation
  if (format === "antigravity") return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: context } }] });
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
export function preToolUse(agentName: string | undefined, rawInput: HookInput = readStdin(), format: HookFormat = "claude"): string | undefined {
  const out = preToolUseDecision(agentName, normalize(rawInput), format);
  // Antigravity requires a decision on every call; "allow" hands over to its normal policy
  return out ?? (format === "antigravity" ? ANTIGRAVITY_ALLOW : undefined);
}

export const ANTIGRAVITY_ALLOW = JSON.stringify({ decision: "allow" });

function preToolUseDecision(agentName: string | undefined, input: HookInput, format: HookFormat): string | undefined {
  const raw = targetsOf(input);
  const command = input.tool_input?.command;
  const unreadablePatch =
    !raw.length && format === "codex" && input.tool_name === "apply_patch" && typeof command === "string" && command.trim() !== "";
  if (!raw.length && !unreadablePatch) return undefined;
  const cwd = input.cwd ?? process.cwd();
  const store = openStore(cwd);
  // shift stays out of projects that do not use it, and out of the way when locks are off
  if (!store.initialized) return undefined;
  const cfg = store.config();
  const mode = cfg.lock_mode;
  if (mode === "off") return undefined;
  if (unreadablePatch) return codexPreToolDeny("shift: could not identify the files in this patch; refusing to apply it without a lock check.");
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
  if (format === "antigravity") return JSON.stringify({ decision: mode === "ask" ? "ask" : "deny", reason });
  // Codex does not support "ask" yet: treat it as deny there
  if (format === "codex") return codexPreToolDeny(reason);
  const decision = mode;
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason },
  });
}

/**
 * Whether a failed Codex lock check should block the edit: only where shift enforces locks, i.e.
 * the project is set up and lock_mode is not "off". An unreadable config counts as enforcing.
 */
export function codexFailsClosed(cwd: string): boolean {
  try {
    const store = openStore(cwd);
    if (!store.initialized) return false;
    try {
      return store.config().lock_mode !== "off";
    } catch {
      return true;
    }
  } catch {
    return false;
  }
}

export function codexPreToolDeny(reason: string): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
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
