import fs from "node:fs";
import path from "node:path";
import { agentOf, ownerLabel, resolveActor, sameActor } from "./identity.js";
import { gitFingerprint, gitInfo } from "./git.js";
import type { AutoHandoverMode } from "./types.js";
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
  /** UserPromptSubmit (Claude Code, Codex) */
  prompt?: string;
  /** Antigravity, every event */
  lastUserInput?: string;
  /** SessionStart: startup | resume | clear | compact | fork */
  source?: string;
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

export function protocolHint(format: HookFormat, autoHandover: AutoHandoverMode = "ask"): string {
  const handoverRule =
    autoHandover === "off"
      ? "Automatic handovers are OFF (manual mode). Do NOT call shift_handover_create automatically at the end of a turn or session; only create a handover when the user explicitly asks or when handing work off to another agent (use shift_release to release locks between steps)."
      : "Only write shift_handover_create when you finish your session or hand work off to another agent (not after every small step; use shift_release to release locks between steps). Include checkable claims with evidence, and say so if you deleted files. If the project changed and nobody handed over at session end, shift asks you (or records a draft itself).";
  return (
    "This project uses shift for multi-agent handovers (MCP tools shift_*). " +
    "Before working on a pending handover: shift_handover_ack, then verify its claims and shift_review. " +
    `Files you change with ${HOOKED_EDIT_TOOLS[format]} are locked for you automatically; call shift_claim before changing files any other way (for example through the shell). ` +
    `${handoverRule} ` +
    "Record decisions with shift_note kind=decision."
  );
}

/** SessionStart: inject what is waiting for this agent. Silent when shift is not set up. */
export function sessionStart(agentName: string | undefined, rawInput: HookInput = readStdin(), format: HookFormat = "claude"): string | undefined {
  const input = normalize(rawInput);
  const store = openStore(input.cwd ?? process.cwd());
  if (!store.initialized) return format === "antigravity" ? JSON.stringify({ injectSteps: [] }) : undefined;
  const agent = resolveActor(agentName);
  store.touch(agent, 0);
  // a new session measures its own changes from here; resume / compact / fork keep the old baseline
  recordBaseline(store, agent, !input.source || input.source === "startup" || input.source === "clear");
  const context = `${protocolHint(format, store.config().auto_handover)}\n\n${statusText(store, agent)}`;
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
  const agent = resolveActor(agentName);
  store.touch(agent);
  const conflicts = store.conflicts(agent, targets);
  if (!conflicts.length) {
    if (cfg.auto_claim) store.claim(agent, targets, "editing (auto)", cfg.auto_claim_ttl_minutes, { auto: true });
    return undefined;
  }
  const rels = targets.map((t) => path.relative(store.work, t)).join(", ");
  const reason =
    `shift: ${rels} ${targets.length > 1 ? "overlap paths" : "is"} locked by ` +
    conflicts.map((l) => `${ownerLabel(l.agent, agent)} (${l.path}: ${l.reason}, until ${l.expires})`).join("; ") +
    `. Coordinate with shift_note to=${agentOf(conflicts[0].agent)}, or wait for shift_release.`;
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
export function sessionEnd(agentName: string | undefined, rawInput: HookInput = readStdin()): string | undefined {
  const input = normalize(rawInput);
  const store = openStore(input.cwd ?? process.cwd());
  if (!store.initialized) return undefined;
  const actor = resolveActor(agentName);
  // leaving with work nobody described: record it before the session is gone
  try {
    if (store.config().auto_handover !== "off") {
      const fp = gitFingerprint(store.work);
      const baseline = store.presence()[actor]?.baseline_fp;
      const handed = latestHandoverFingerprint(store);
      const untouched = baseline ? baseline === fp : !gitInfo(store.work)?.dirty && handed === undefined;
      if (fp && handed !== fp && !untouched) autoHandover(store, actor);
    }
  } finally {
    store.release(actor, undefined, { autoOnly: true });
    store.endSession(actor);
  }
  return undefined;
}

/**
 * Turn end (Claude Code Stop, Codex Stop, Antigravity Stop, Gemini AfterAgent): if the project
 * changed since the last handover, make sure a handover exists without the user asking.
 *   auto_handover "ask": Claude Code is told to write one now (it can continue the turn);
 *   other hosts, a second stop, or "draft": shift records a draft handover from git itself.
 * Each working-tree state is handled once per session, and a session that handed over less than
 * handover_interval_minutes ago is left alone (session end catches the rest).
 */
export function turnEnd(agentName: string | undefined, rawInput: HookInput = readStdin(), format: HookFormat = "claude"): string | undefined {
  const input = normalize(rawInput);
  const store = openStore(input.cwd ?? process.cwd());
  if (!store.initialized) return undefined;
  const actor = resolveActor(agentName);
  store.touch(actor);
  const prompt = (input.lastUserInput ?? "").trim();
  if (prompt) store.setPresence(actor, { last_prompt: prompt.replace(/\s+/g, " ").slice(0, 300) });
  const cfg = store.config();
  const mode: AutoHandoverMode = cfg.auto_handover;
  if (mode === "off") return undefined;
  const fp = gitFingerprint(store.work);
  if (!fp) return undefined; // without git there is no reliable way to see what changed
  if (latestHandoverFingerprint(store) === fp) return undefined; // already handed over
  const baseline = store.presence()[actor]?.baseline_fp;
  if (baseline === fp) return undefined; // nothing changed since this session started
  if (!baseline && !gitInfo(store.work)?.dirty && latestHandoverFingerprint(store) === undefined) return undefined; // no reference: only act on uncommitted work
  const me = store.presence()[actor];
  if (me?.checked_fp === fp) return undefined; // this state was handled in an earlier stop
  store.setPresence(actor, { checked_fp: fp });
  const own = store
    .listHandovers()
    .filter((h) => sameActor(h.from, h.from_instance, actor))
    .at(-1);
  if (own && Date.now() - Date.parse(own.created) < cfg.handover_interval_minutes * 60_000) return undefined;
  if (mode === "ask" && format === "claude" && !input.stop_hook_active) {
    const g = gitInfo(store.work);
    const changed = g?.files ?? [];
    const deleted = g?.deleted ?? [];
    const list = (xs: string[]) => xs.slice(0, 8).join(", ") + (xs.length > 8 ? ` and ${xs.length - 8} more` : "");
    const reason =
      `shift: the project changed since the last handover` +
      (changed.length ? ` (changed: ${list(changed)}${deleted.length ? `; deleted: ${list(deleted)}` : ""})` : "") +
      `. Write a handover now with shift_handover_create: one claim per finished item with evidence, plus not_done, next_steps and risks; ` +
      `call it out explicitly if you deleted files. Do not ask the user first. If the work is still in progress, hand over what is done so far.`;
    return JSON.stringify({ decision: "block", reason });
  }
  autoHandover(store, actor);
  return undefined;
}

/**
 * Remember the working-tree state a session starts from, so changes that were already there (or
 * belong to an earlier session) are not attributed to it. `reset` at session start; otherwise only
 * the first time (hosts without a session-start hook).
 */
function recordBaseline(store: ReturnType<typeof openStore>, actor: string, reset: boolean): void {
  if (!reset && store.presence()[actor]?.baseline_fp) return;
  const fp = gitFingerprint(store.work);
  if (fp) store.setPresence(actor, { baseline_fp: fp, checked_fp: undefined });
}

/** Fingerprint recorded by the newest handover on the current branch, if any. */
function latestHandoverFingerprint(store: ReturnType<typeof openStore>): string | undefined {
  const branch = gitInfo(store.work)?.branch;
  return store
    .listHandovers()
    .filter((h) => h.git?.fingerprint && (h.git.branch ?? "") === (branch ?? ""))
    .at(-1)?.git?.fingerprint;
}

/** Draft handover written by shift from git, for work the agent did not describe. */
export function autoHandover(store: ReturnType<typeof openStore>, actor: string) {
  const prompt = store.presence()[actor]?.last_prompt;
  return store.createHandover(actor, {
    goal: prompt ? `Auto-recorded: ${prompt}` : "Auto-recorded work (the agent did not write a handover)",
    not_done: ["shift recorded this from git because the agent did not write a handover. Nothing here was claimed or verified: review the diff before relying on it."],
    risks: ["Changes in a shared working tree may include other sessions' work."],
    keep_locks: true,
    auto: true,
  });
}

/** Claude Code Stop: turn-end handover check (the old remind_handover reminder is folded into it). */
export function stop(agentName: string | undefined, input: HookInput = readStdin()): string | undefined {
  return turnEnd(agentName, input, "claude");
}

/**
 * Heartbeat for turn boundaries (prompt submitted, turn finished, agent invoked): an agent that only
 * reads files or runs commands would otherwise look idle. Throttled by touch(); prints nothing.
 */
export function heartbeat(agentName: string | undefined, rawInput: HookInput = readStdin()): string | undefined {
  const input = normalize(rawInput);
  const store = openStore(input.cwd ?? process.cwd());
  if (!store.initialized) return undefined;
  const actor = resolveActor(agentName);
  store.touch(actor);
  recordBaseline(store, actor, false);
  const prompt = (input.prompt ?? input.lastUserInput ?? "").trim();
  // the prompt becomes the goal of an auto handover if the agent never writes one
  if (prompt) store.setPresence(actor, { last_prompt: prompt.replace(/\s+/g, " ").slice(0, 300) });
  return undefined;
}
