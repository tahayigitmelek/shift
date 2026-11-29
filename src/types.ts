import type { GitInfo } from "./git.js";

export type HandoverStatus = "open" | "acked" | "verified" | "partial" | "disputed" | "superseded" | "closed";
export type AutoHandoverMode = "ask" | "draft" | "off";
export type Verdict = "confirmed" | "disputed" | "unverified";
export type NoteKind = "note" | "decision" | "question" | "answer" | "warning";
export type LockMode = "deny" | "ask" | "off";

export interface Claim {
  text: string;
  evidence?: string;
  /** Shell command that proves the claim (exit code 0 = confirmed). */
  cmd?: string;
}

export interface Handover {
  id: string;
  from: string;
  /** Session of the author (host PID), so another session of the same AI can take it over. */
  from_instance?: string;
  to: string; // agent id or "all"
  status: HandoverStatus;
  created: string;
  acked_by?: string;
  acked_instance?: string;
  acked_at?: string;
  goal: string;
  done: Claim[];
  not_done: string[];
  next_steps: string[];
  risks: string[];
  verification: string[];
  files: string[];
  git?: GitInfo;
  tasks?: string[];
  reviews: string[];
  /** Written by shift itself because the agent did not describe its work. */
  auto?: boolean;
  /** A later handover from the same session replaced this one before anyone took it. */
  superseded_by?: string;
}

export interface ClaimVerdict {
  claim: number; // index into Handover.done
  verdict: Verdict;
  note?: string;
}

export interface Review {
  id: string;
  handover: string;
  reviewer: string;
  created: string;
  result: Extract<HandoverStatus, "verified" | "partial" | "disputed">;
  summary: string;
  verdicts: ClaimVerdict[];
}

export interface Note {
  id: string;
  author: string;
  author_instance?: string;
  kind: NoteKind;
  to?: string;
  text: string;
  files: string[];
  ref?: string;
  created: string;
  read_by: string[];
}

export interface Lock {
  path: string;
  agent: string;
  reason: string;
  created: string;
  expires: string;
  /** Taken automatically by the edit hook; released at session end or handover. */
  auto?: boolean;
  /** Linked git worktree the lock applies to; absent = main worktree. */
  worktree?: string;
}

export interface Config {
  lock_mode: LockMode;
  lock_ttl_minutes: number;
  auto_claim: boolean;
  auto_claim_ttl_minutes: number;
  verify_allow: string[];
  verify_timeout_seconds: number;
  compact_threshold: number;
  presence_active_minutes: number;
  presence_stale_minutes: number;
  remind_handover: boolean;
  remind_interval_minutes: number;
  auto_handover: AutoHandoverMode;
  handover_interval_minutes: number;
  worktree_dir: string;
  notify: boolean;
  notify_command: string[];
}

export type TaskStatus = "todo" | "doing" | "blocked" | "done" | "dropped";

export interface TaskEvent {
  ts: string;
  agent: string;
  change: string;
}

export interface Task {
  id: string;
  title: string;
  description?: string;
  status: TaskStatus;
  owner?: string;
  created_by: string;
  created: string;
  updated: string;
  depends_on: string[];
  handovers: string[];
  history: TaskEvent[];
}

export interface Presence {
  last_seen: string;
  /** OS PID of the host process when detected automatically (omitted for synthetic/env instances). */
  host_pid?: number;
  /** ISO timestamp recorded when the session ended cleanly. */
  ended_at?: string;
  reminded_at?: string;
  /** Last prompt the user gave this session (truncated), used as the goal of auto handovers. */
  last_prompt?: string;
  /** Working-tree fingerprint the turn-end check last handled for this session. */
  checked_fp?: string;
  /** Working-tree fingerprint when this session started: its own changes are measured from here. */
  baseline_fp?: string;
}

export interface Event {
  ts: string;
  agent: string;
  type: string;
  ref?: string;
  summary: string;
}
