import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { newId, readIfExists, withMutex, writeAtomic } from "./fsutil.js";
import { gitBranch, gitInfo, gitMainWorktree, gitToplevel } from "./git.js";
import { agentOf, detectedHostPid, instanceOf, isPidAlive, sameActor } from "./identity.js";
import { refreshDashboardIfOpen } from "./dashboard.js";
import { notificationFor, sendNotification } from "./notify.js";
import { fromDoc, renderHandover, renderNote, renderReview, toDoc } from "./render.js";
import type {
  AutoHandoverMode,
  Claim,
  ClaimVerdict,
  Config,
  Event,
  Handover,
  HandoverStatus,
  Lock,
  Note,
  NoteKind,
  Presence,
  Review,
} from "./types.js";

export function normalizeAutoHandover(value: unknown): AutoHandoverMode {
  if (value === true) return "ask";
  if (value === false) return "off";
  if (typeof value === "string") {
    switch (value.trim().toLowerCase()) {
      case "ask":
      case "auto":
      case "on":
      case "true":
      case "1":
        return "ask";
      case "draft":
        return "draft";
      case "off":
      case "manual":
      case "false":
      case "0":
        return "off";
    }
  }
  throw new Error(`Invalid auto_handover value "${String(value)}". Use: ask, draft, off (or on/auto/manual).`);
}

export const DEFAULT_CONFIG: Config = {
  lock_mode: "deny",
  lock_ttl_minutes: 120,
  auto_claim: true,
  auto_claim_ttl_minutes: 30,
  verify_allow: [],
  verify_timeout_seconds: 300,
  compact_threshold: 20,
  presence_active_minutes: 10,
  presence_stale_minutes: 20,
  // retired: folded into auto_handover; kept so old config files still parse
  remind_handover: false,
  remind_interval_minutes: 60,
  auto_handover: "ask",
  handover_interval_minutes: 15,
  worktree_dir: "../{repo}.worktrees",
  notify: false,
  notify_command: [],
};

const CONFIG_HEADER = `# lock_mode: deny | ask | off      how the edit hook treats paths another agent has claimed
# auto_claim: true | false        the edit hook locks a file on first edit (released at session end / handover)
# verify_allow: [npm test, ...]   command prefixes shift_verify may run by itself; others are only listed
# compact_threshold: N            suggest compaction when this many reviewed handovers/notes pile up
# presence_stale_minutes: N       auto locks of an agent silent this long are dropped
# auto_handover: ask | draft | off   at turn end, when the project changed since the last handover:
#                                 ask = tell the agent to write one (Claude Code), others get a draft;
#                                 draft = shift records a draft handover itself; off = nothing
# handover_interval_minutes: N    ask a session at most this often; session end catches the rest
# worktree_dir: path              where shiftctl worktree add creates worktrees ({repo} = project folder)
# notify: true | false            desktop notification on handovers, disputes, questions, warnings, notes to human
# notify_command: [ntfy, publish, my-topic]   custom notifier; title and message are appended as arguments
`;

/**
 * Project root (where .shift/ lives): SHIFT_ROOT, else nearest ancestor with .shift/, else the main
 * git worktree (so linked worktrees share one .shift/), else cwd.
 */
export function findRoot(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): string {
  if (env.SHIFT_ROOT) return path.resolve(env.SHIFT_ROOT);
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".shift"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return gitMainWorktree(cwd) ?? gitToplevel(cwd) ?? path.resolve(cwd);
}

/** Store for an agent working in `cwd`: shared root, plus the agent's own worktree for git and paths. */
export function openStore(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): Store {
  const root = findRoot(cwd, env);
  return new Store(root, undefined, gitToplevel(cwd) ?? root);
}

export interface CreateHandoverInput {
  to?: string;
  goal: string;
  done?: Claim[];
  not_done?: string[];
  next_steps?: string[];
  risks?: string[];
  verification?: string[];
  files?: string[];
  /** Task ids this handover reports on. */
  tasks?: string[];
  /** Keep your locks after the handover (default: release them). */
  keep_locks?: boolean;
  /** Recorded by shift because the agent did not write a handover. */
  auto?: boolean;
}

export interface AddNoteInput {
  text: string;
  kind?: NoteKind;
  to?: string;
  files?: string[];
  ref?: string;
}

export class Store {
  readonly root: string;
  readonly dir: string;
  /** Top of the worktree this agent works in; equals root except in linked git worktrees. */
  readonly work: string;
  /** Test seam: replaces the desktop notifier. */
  notifier?: (cfg: Config, message: string) => void;

  constructor(root: string, private readonly clock: () => Date = () => new Date(), work?: string) {
    this.root = root;
    this.dir = path.join(root, ".shift");
    this.work = work ?? root;
  }

  get initialized(): boolean {
    return fs.existsSync(this.dir);
  }

  /** @internal helpers below are shared with the feature modules (tasks, presence, stats). */
  now(): string {
    return this.clock().toISOString();
  }

  p(...parts: string[]): string {
    return path.join(this.dir, ...parts);
  }

  init(): void {
    for (const d of ["handovers", "reviews", "notes", "tasks"]) fs.mkdirSync(this.p(d), { recursive: true });
    if (!fs.existsSync(this.p("config.yml"))) writeAtomic(this.p("config.yml"), CONFIG_HEADER + YAML.stringify(DEFAULT_CONFIG));
    // ephemeral state stays out of git; add missing lines so older projects pick up new entries
    const ignore = readIfExists(this.p(".gitignore")) ?? "";
    const missing = ["locks.json", "presence.json", "dashboard.html", "ui.json", "ui-server.json", ".mutex/", "*.tmp"].filter(
      (l) => !ignore.split("\n").includes(l),
    );
    if (missing.length) writeAtomic(this.p(".gitignore"), ignore + (ignore && !ignore.endsWith("\n") ? "\n" : "") + missing.join("\n") + "\n");
  }

  config(): Config {
    const raw = readIfExists(this.p("config.yml"));
    const merged = { ...DEFAULT_CONFIG, ...(raw ? (YAML.parse(raw) ?? {}) : {}) };
    merged.auto_handover = normalizeAutoHandover(merged.auto_handover);
    if (process.env.SHIFT_AUTO_HANDOVER?.trim()) {
      merged.auto_handover = normalizeAutoHandover(process.env.SHIFT_AUTO_HANDOVER);
    }
    return merged;
  }

  setConfig(patch: Partial<Config>): Config {
    if (!this.initialized) throw new Error("Not initialized. Run shiftctl init first.");
    const raw = readIfExists(this.p("config.yml"));
    const current = raw ? (YAML.parse(raw) ?? {}) : {};
    const normalized: Partial<Config> = { ...patch };
    if (normalized.auto_handover !== undefined) {
      normalized.auto_handover = normalizeAutoHandover(normalized.auto_handover);
    }
    const next = { ...DEFAULT_CONFIG, ...current, ...normalized };
    writeAtomic(this.p("config.yml"), CONFIG_HEADER + YAML.stringify(next));
    return this.config();
  }

  // ---------- events ----------

  log(agent: string, type: string, summary: string, ref?: string): void {
    const ev: Event = { ts: this.now(), agent: agentOf(agent), type, ref, summary };
    fs.appendFileSync(this.p("log.jsonl"), JSON.stringify(ev) + "\n");
    refreshDashboardIfOpen(this);
    const cfg = this.config();
    if (cfg.notify) {
      const msg = notificationFor(ev);
      if (msg) (this.notifier ?? sendNotification)(cfg, msg);
    }
  }

  events(limit = 20): Event[] {
    const raw = readIfExists(this.p("log.jsonl")) ?? "";
    return raw
      .split("\n")
      .filter(Boolean)
      .slice(-limit)
      .map((l) => JSON.parse(l) as Event);
  }

  // ---------- generic doc io ----------

  readAll<T>(sub: string, opts: { archived?: boolean } = {}): T[] {
    const dirs = [this.p(sub), ...(opts.archived ? [this.p("archive", sub)] : [])];
    return dirs
      .filter((d) => fs.existsSync(d))
      .flatMap((d) => fs.readdirSync(d).filter((f) => f.endsWith(".md")).map((f) => path.join(d, f)))
      .sort((a, b) => path.basename(a).localeCompare(path.basename(b)))
      .map((f) => fromDoc<T>(fs.readFileSync(f, "utf8")));
  }

  readOne<T>(sub: string, id: string): T {
    if (!/^[a-z]+-[0-9a-f-]+$/i.test(id)) throw new Error(`shift: invalid id "${id}"`);
    const raw = readIfExists(this.p(sub, `${id}.md`)) ?? readIfExists(this.p("archive", sub, `${id}.md`));
    if (!raw) throw new Error(`shift: ${sub.replace(/s$/, "")} "${id}" not found`);
    return fromDoc<T>(raw);
  }

  private writeHandover(h: Handover): void {
    writeAtomic(this.p("handovers", `${h.id}.md`), toDoc(h, renderHandover(h)));
  }

  // ---------- handovers ----------

  createHandover(agent: string, input: CreateHandoverInput): Handover {
    this.init();
    const h = withMutex(this.dir, () => {
      // base = HEAD of the previous handover on the same branch, so parallel branches do not mix
      const branch = gitBranch(this.work);
      const prev = this.listHandovers().filter((h) => h.git?.head && h.git.branch === branch).at(-1);
      const git = gitInfo(this.work, prev?.git?.head);
      const files = [...new Set([...(input.files ?? []), ...(git?.files ?? [])])].sort();
      const rawTo = input.to?.trim();
      const to = !rawTo || rawTo === "any" ? "all" : rawTo;
      const h: Handover = {
        id: newId("ho", this.clock()),
        from: agentOf(agent),
        ...(instanceOf(agent) ? { from_instance: instanceOf(agent) } : {}),
        to,
        status: "open",
        created: this.now(),
        goal: input.goal,
        done: (input.done ?? []).map((c) => ({ text: c.text, ...(c.evidence ? { evidence: c.evidence } : {}), ...(c.cmd ? { cmd: c.cmd } : {}) })),
        not_done: input.not_done ?? [],
        next_steps: input.next_steps ?? [],
        risks: input.risks ?? [],
        verification: input.verification ?? [],
        files,
        ...(input.tasks?.length ? { tasks: input.tasks } : {}),
        ...(git ? { git } : {}),
        reviews: [],
        ...(input.auto ? { auto: true } : {}),
      };
      this.writeHandover(h);
      // An unclaimed handover from the same session on the same branch is superseded
      // (auto-recorded drafts are removed outright; manual handovers become `superseded`,
      // and at most MAX_SUPERSEDED older superseded handovers are kept on disk).
      const MAX_SUPERSEDED = 2;
      for (const old of this.listHandovers({ status: ["open"] })) {
        if (old.id === h.id || !sameActor(old.from, old.from_instance, agent)) continue;
        if (old.from_instance !== h.from_instance || (old.git?.branch ?? "") !== (h.git?.branch ?? "")) continue;
        if (h.auto && (!old.auto || old.to !== h.to)) continue;
        if (old.auto) {
          fs.rmSync(this.p("handovers", `${old.id}.md`), { force: true });
        } else if (!h.auto && (h.to === "all" || old.to === h.to)) {
          this.writeHandover({ ...old, status: "superseded", superseded_by: h.id });
        }
      }
      const superseded = this.listHandovers({ status: ["superseded"] });
      if (superseded.length > MAX_SUPERSEDED) {
        for (const stale of superseded.slice(0, superseded.length - MAX_SUPERSEDED)) {
          fs.rmSync(this.p("handovers", `${stale.id}.md`), { force: true });
        }
      }
      this.log(agent, "handover.create", `→ ${h.to}: ${h.goal.split("\n")[0]}`, h.id);
      return h;
    });
    if (!input.keep_locks) this.release(agent);
    return h;
  }

  listHandovers(filter: { status?: HandoverStatus[]; for?: string } = {}): Handover[] {
    return this.readAll<Handover>("handovers").filter(
      (h) =>
        (!filter.status || filter.status.includes(h.status)) &&
        (!filter.for ||
          (!sameActor(h.from, h.from_instance, filter.for) &&
            (h.to === "all" || h.to === "any" || h.to === agentOf(filter.for)))),
    );
  }

  getHandover(id: string): Handover {
    return this.readOne<Handover>("handovers", id);
  }

  /** Handovers waiting for `agent`: addressed to it (or any), not its own, not yet reviewed. */
  pendingFor(agent: string): Handover[] {
    return this.listHandovers({ for: agent, status: ["open", "acked"] }).filter(
      (h) => h.status === "open" || (!!h.acked_by && sameActor(h.acked_by, h.acked_instance, agent)),
    );
  }

  ackHandover(agent: string, id: string): Handover {
    return withMutex(this.dir, () => {
      const h = this.getHandover(id);
      if (sameActor(h.from, h.from_instance, agent)) throw new Error("shift: cannot ack your own handover");
      if (h.status !== "open" && !(h.acked_by && sameActor(h.acked_by, h.acked_instance, agent)))
        throw new Error(`shift: handover ${id} is already ${h.status}${h.acked_by ? ` (by ${h.acked_by})` : ""}`);
      if (h.status === "open") {
        h.status = "acked";
        h.acked_by = agentOf(agent);
        if (instanceOf(agent)) h.acked_instance = instanceOf(agent);
        h.acked_at = this.now();
        this.writeHandover(h);
        this.log(agent, "handover.ack", `took over from ${h.from}`, h.id);
      }
      return h;
    });
  }

  closeHandover(agent: string, id: string): Handover {
    return withMutex(this.dir, () => {
      const h = this.getHandover(id);
      if (h.status === "closed") return h;
      if (h.status === "superseded") throw new Error(`shift: handover ${id} is superseded`);
      h.status = "closed";
      h.acked_by ??= agentOf(agent);
      h.acked_at ??= this.now();
      this.writeHandover(h);
      this.log(agent, "handover.close", `closed ${h.id}`, h.id);
      return h;
    });
  }

  deleteHandover(id: string, actor = "human"): void {
    withMutex(this.dir, () => {
      const candidates = [this.p("handovers", `${id}.md`), this.p("archive", "handovers", `${id}.md`)];
      const file = candidates.find((p) => fs.existsSync(p));
      if (!file) throw new Error(`shift: handover ${id} not found`);
      fs.unlinkSync(file);
      this.log(actor, "handover.delete", `deleted ${id}`, id);
    });
  }

  deleteSupersededHandovers(actor = "human"): string[] {
    return withMutex(this.dir, () => {
      const stale = this.listHandovers({ status: ["superseded"] });
      const deleted: string[] = [];
      for (const h of stale) {
        const file = this.p("handovers", `${h.id}.md`);
        if (fs.existsSync(file)) {
          fs.unlinkSync(file);
          deleted.push(h.id);
        }
      }
      if (deleted.length) this.log(actor, "handover.purge", `deleted ${deleted.length} superseded handover(s)`);
      return deleted;
    });
  }

  reviewHandover(agent: string, id: string, input: { verdicts: ClaimVerdict[]; summary: string }): Review {
    return withMutex(this.dir, () => {
      const h = this.getHandover(id);
      if (sameActor(h.from, h.from_instance, agent)) throw new Error("shift: cannot review your own handover");
      for (const v of input.verdicts) {
        if (!Number.isInteger(v.claim) || v.claim < 0 || v.claim >= h.done.length)
          throw new Error(`shift: claim index ${v.claim} out of range (handover has ${h.done.length} claims)`);
      }
      // claims without a verdict count as unverified
      const byClaim = new Map(input.verdicts.map((v) => [v.claim, v]));
      const verdicts = h.done.map((_, i) => byClaim.get(i) ?? { claim: i, verdict: "unverified" as const });
      const result: Review["result"] = verdicts.some((v) => v.verdict === "disputed")
        ? "disputed"
        : verdicts.every((v) => v.verdict === "confirmed")
          ? "verified"
          : "partial";
      const r: Review = {
        id: newId("rv", this.clock()),
        handover: id,
        reviewer: agentOf(agent),
        created: this.now(),
        result,
        summary: input.summary,
        verdicts,
      };
      writeAtomic(this.p("reviews", `${r.id}.md`), toDoc(r, renderReview(r, h)));
      h.status = result;
      h.reviews.push(r.id);
      if (!h.acked_by) {
        h.acked_by = agentOf(agent);
        if (instanceOf(agent)) h.acked_instance = instanceOf(agent);
        h.acked_at = this.now();
      }
      this.writeHandover(h);
      const disputed = verdicts.filter((v) => v.verdict === "disputed").length;
      this.log(agent, "handover.review", `${result}${disputed ? ` (${disputed} disputed)` : ""}`, id);
      return r;
    });
  }

  getReview(id: string): Review {
    return this.readOne<Review>("reviews", id);
  }

  // ---------- notes / messages ----------

  addNote(agent: string, input: AddNoteInput): Note {
    this.init();
    const n: Note = {
      id: newId("nt", this.clock()),
      author: agentOf(agent),
      ...(instanceOf(agent) ? { author_instance: instanceOf(agent) } : {}),
      kind: input.kind ?? "note",
      ...(input.to ? { to: input.to } : {}),
      text: input.text,
      files: input.files ?? [],
      ...(input.ref ? { ref: input.ref } : {}),
      created: this.now(),
      read_by: [],
    };
    writeAtomic(this.p("notes", `${n.id}.md`), toDoc(n, renderNote(n)));
    this.log(agent, `note.${n.kind}`, `${n.to ? `→ ${n.to}: ` : ""}${n.text.split("\n")[0]}`, n.id);
    return n;
  }

  listNotes(filter: { kind?: NoteKind[]; limit?: number } = {}): Note[] {
    const all = this.readAll<Note>("notes").filter((n) => !filter.kind || filter.kind.includes(n.kind));
    return filter.limit ? all.slice(-filter.limit) : all;
  }

  unreadFor(agent: string): Note[] {
    return this.readAll<Note>("notes").filter(
      (n) =>
        (n.to === agentOf(agent) || n.to === "all") &&
        !sameActor(n.author, n.author_instance, agent) &&
        !n.read_by.includes(agentOf(agent)),
    );
  }

  /** Return unread notes addressed to `agent` and mark them read. */
  readInbox(agent: string): Note[] {
    return withMutex(this.dir, () => {
      const unread = this.unreadFor(agent);
      for (const n of unread) {
        n.read_by.push(agentOf(agent));
        writeAtomic(this.p("notes", `${n.id}.md`), toDoc(n, renderNote(n)));
      }
      return unread;
    });
  }

  // ---------- compaction ----------

  /** The rolling project summary written by compaction, if any. */
  summary(): { text: string; updated: string; by: string } | undefined {
    const raw = readIfExists(this.p("SUMMARY.md"));
    if (!raw) return undefined;
    const meta = fromDoc<{ updated: string; by: string }>(raw);
    const text = raw.replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
    return { text, updated: meta.updated, by: meta.by };
  }

  /**
   * Items that can be folded into the summary: reviewed handovers (and their reviews) and
   * non-decision notes that are not waiting to be read. The newest `keepLast` of each stay live.
   * Decisions are never archived: they stay binding and visible.
   */
  compactCandidates(keepLast = 5): { handovers: Handover[]; reviews: Review[]; notes: Note[] } {
    const reviewed = this.listHandovers({ status: ["verified", "partial", "disputed"] });
    const handovers = keepLast > 0 ? reviewed.slice(0, -keepLast) : reviewed;
    const reviews = handovers.flatMap((h) => h.reviews.map((r) => this.getReview(r)));
    const settled = this.readAll<Note>("notes").filter(
      (n) => n.kind !== "decision" && (!n.to || n.to === "all" || n.read_by.includes(n.to)),
    );
    const notes = keepLast > 0 ? settled.slice(0, -keepLast) : settled;
    return { handovers, reviews, notes };
  }

  /** Write the new summary and move the given handovers (with their reviews) and notes to archive/. */
  compactCommit(agent: string, summaryText: string, ids: string[]): string[] {
    if (!summaryText.trim()) throw new Error("shift: summary is empty");
    return withMutex(this.dir, () => {
      const c = this.compactCandidates(0);
      const allowed = new Map<string, string>([
        ...c.handovers.map((h) => [h.id, "handovers"] as [string, string]),
        ...c.notes.map((n) => [n.id, "notes"] as [string, string]),
      ]);
      const bad = ids.filter((id) => !allowed.has(id));
      if (bad.length) throw new Error(`shift: not archivable (open, unread, decision or unknown): ${bad.join(", ")}`);
      const moves: Array<[string, string]> = [];
      for (const id of ids) {
        const sub = allowed.get(id)!;
        moves.push([sub, id]);
        if (sub === "handovers") for (const r of c.handovers.find((h) => h.id === id)!.reviews) moves.push(["reviews", r]);
      }
      const prev = this.summary();
      writeAtomic(this.p("SUMMARY.md"), toDoc({ updated: this.now(), by: agent, previous_update: prev?.updated ?? null }, summaryText));
      for (const [sub, id] of moves) {
        const from = this.p(sub, `${id}.md`);
        if (!fs.existsSync(from)) continue;
        fs.mkdirSync(this.p("archive", sub), { recursive: true });
        fs.renameSync(from, this.p("archive", sub, `${id}.md`));
      }
      this.log(agent, "compact", `archived ${ids.length} item(s), summary updated`);
      return moves.map(([, id]) => id);
    });
  }

  // ---------- presence ----------

  presence(): Record<string, Presence> {
    const raw = readIfExists(this.p("presence.json"));
    return raw ? (JSON.parse(raw) as Record<string, Presence>) : {};
  }

  /** Record that `agent` is alive. Throttled: writes at most once per `throttleMs`. */
  touch(agent: string, throttleMs = 30_000): void {
    if (!this.initialized || agent === "unknown") return;
    const now = this.clock().getTime();
    const prev = this.presence()[agent];
    if (prev?.last_seen && !prev.ended_at && now - Date.parse(prev.last_seen) < throttleMs) return;
    const hostPid = detectedHostPid(agent);
    withMutex(this.dir, () => {
      const all = this.presence();
      const next: Presence = { ...all[agent], last_seen: new Date(now).toISOString(), ...(hostPid ? { host_pid: hostPid } : {}) };
      delete next.ended_at;
      all[agent] = next;
      // a session-tagged heartbeat retires the untagged record older versions wrote for this agent;
      // otherwise one session would show up as "claude #1" and "claude #2"
      if (instanceOf(agent)) delete all[agentOf(agent)];
      writeAtomic(this.p("presence.json"), JSON.stringify(all, null, 2));
    });
    // a heartbeat changes who is active: keep the shared dashboard in step (throttled with the write)
    refreshDashboardIfOpen(this);
  }

  /** Mark a session as ended so it stops appearing active immediately. */
  endSession(agent: string): void {
    if (!this.initialized || agent === "unknown") return;
    withMutex(this.dir, () => {
      const all = this.presence();
      if (!all[agent]) return;
      all[agent] = { ...all[agent], ended_at: this.now() };
      writeAtomic(this.p("presence.json"), JSON.stringify(all, null, 2));
    });
    refreshDashboardIfOpen(this);
  }

  /** Whether a presence entry represents a live session (not ended and host PID still running). */
  static isSessionLive(p: Presence | undefined): boolean {
    if (!p) return false;
    if (p.ended_at) return false;
    if (p.host_pid && !isPidAlive(p.host_pid)) return false;
    return true;
  }

  /** Merge fields into this actor's presence record (prompt, checked fingerprint). */
  setPresence(agent: string, patch: Partial<Presence>): void {
    if (!this.initialized) return;
    withMutex(this.dir, () => {
      const all = this.presence();
      all[agent] = { ...all[agent], last_seen: all[agent]?.last_seen ?? this.now(), ...patch };
      writeAtomic(this.p("presence.json"), JSON.stringify(all, null, 2));
    });
  }

  markReminded(agent: string): void {
    withMutex(this.dir, () => {
      const all = this.presence();
      all[agent] = { last_seen: all[agent]?.last_seen ?? this.now(), reminded_at: this.now() };
      writeAtomic(this.p("presence.json"), JSON.stringify(all, null, 2));
    });
  }

  /**
   * Presence as sessions to display: an untagged record ("claude", from older versions or a host
   * without session detection) is hidden when a session-tagged one ("claude#7821") exists.
   */
  sessions(): Record<string, Presence> {
    const all = this.presence();
    const tagged = new Set(Object.keys(all).filter((k) => instanceOf(k)).map(agentOf));
    return Object.fromEntries(Object.entries(all).filter(([k]) => instanceOf(k) || !tagged.has(k)));
  }

  /** Agents seen within `presence_active_minutes` whose session is still live, most recent first. */
  activeAgents(): Array<{ agent: string; last_seen: string }> {
    const cutoff = this.clock().getTime() - this.config().presence_active_minutes * 60_000;
    return Object.entries(this.sessions())
      .filter(([, p]) => Store.isSessionLive(p) && Date.parse(p.last_seen) >= cutoff)
      .map(([agent, p]) => ({ agent, last_seen: p.last_seen }))
      .sort((a, b) => b.last_seen.localeCompare(a.last_seen));
  }

  // ---------- locks ----------

  private normPath(p: string): string {
    const abs = path.resolve(this.work, p);
    const rel = path.relative(this.work, abs).split(path.sep).join("/");
    if (rel.startsWith("..")) throw new Error(`shift: path "${p}" is outside the project`);
    return rel.replace(/\/+$/, "") || ".";
  }

  /** Live locks: unexpired, minus auto locks of agents that have gone silent or exited. */
  private readLocks(): Lock[] {
    const raw = readIfExists(this.p("locks.json"));
    const now = this.clock().getTime();
    const presence = this.presence();
    const staleMs = this.config().presence_stale_minutes * 60_000;
    const gone = (agent: string) => {
      const p = presence[agent];
      if (!p) return false;
      if (!Store.isSessionLive(p)) return true;
      return now - Date.parse(p.last_seen) > staleMs;
    };
    return (raw ? (JSON.parse(raw) as Lock[]) : []).filter((l) => Date.parse(l.expires) > now && !(l.auto && gone(l.agent)));
  }

  locks(): Lock[] {
    return this.readLocks();
  }

  /** A lock belongs to this actor: same agent and same session (locks without a session match any). */
  static mine(l: Lock, actor: string): boolean {
    return sameActor(agentOf(l.agent), instanceOf(l.agent), actor);
  }

  private static covers(lockPath: string, target: string): boolean {
    return lockPath === "." || target === lockPath || target.startsWith(lockPath + "/") || lockPath.startsWith(target + "/");
  }

  /**
   * Locks held by agents other than `agent` that overlap any of `paths` in the same worktree.
   * Agents in different git worktrees edit separate copies; their changes meet at merge time.
   */
  conflicts(agent: string, paths: string[]): Lock[] {
    const targets = paths.map((p) => this.normPath(p));
    return this.readLocks().filter(
      (l) => !Store.mine(l, agent) && (l.worktree ?? this.root) === this.work && targets.some((t) => Store.covers(l.path, t)),
    );
  }

  claim(
    agent: string,
    paths: string[],
    reason: string,
    ttlMinutes?: number,
    opts: { auto?: boolean } = {},
  ): { claimed: Lock[]; conflicts: Lock[] } {
    this.init();
    return withMutex(this.dir, () => {
      const conflicts = this.conflicts(agent, paths);
      if (conflicts.length) return { claimed: [], conflicts };
      const ttl = ttlMinutes ?? this.config().lock_ttl_minutes;
      const now = this.clock();
      const targets = [...new Set(paths.map((p) => this.normPath(p)))];
      const existing = this.readLocks();
      // an explicit claim upgrades an auto lock; an auto claim never downgrades an explicit one
      const explicit = new Set(existing.filter((l) => Store.mine(l, agent) && !l.auto).map((l) => l.path));
      const kept = existing.filter((l) => !(Store.mine(l, agent) && targets.includes(l.path)));
      const claimed: Lock[] = targets.map((t) => ({
        path: t,
        agent,
        reason,
        created: now.toISOString(),
        expires: new Date(now.getTime() + ttl * 60_000).toISOString(),
        ...(opts.auto && !explicit.has(t) ? { auto: true } : {}),
        ...(this.work !== this.root ? { worktree: this.work } : {}),
      }));
      writeAtomic(this.p("locks.json"), JSON.stringify([...kept, ...claimed], null, 2));
      // auto claims renew on every edit; logging each one would flood the log
      const fresh = claimed.filter((l) => !opts.auto || !existing.some((e) => e.agent === agent && e.path === l.path));
      if (fresh.length) this.log(agent, opts.auto ? "lock.auto" : "lock.claim", `${fresh.map((l) => l.path).join(", ")} (${reason})`);
      return { claimed, conflicts: [] };
    });
  }

  /** Release the given paths, or all of `agent`'s locks when none given. */
  release(agent: string, paths?: string[], opts: { autoOnly?: boolean } = {}): Lock[] {
    if (!this.initialized) return [];
    return withMutex(this.dir, () => {
      const targets = paths?.length ? paths.map((p) => this.normPath(p)) : undefined;
      const all = this.readLocks();
      const released = all.filter(
        (l) => Store.mine(l, agent) && (!targets || targets.includes(l.path)) && (!opts.autoOnly || l.auto),
      );
      writeAtomic(this.p("locks.json"), JSON.stringify(all.filter((l) => !released.includes(l)), null, 2));
      if (released.length) this.log(agent, "lock.release", released.map((l) => l.path).join(", "));
      return released;
    });
  }
}
