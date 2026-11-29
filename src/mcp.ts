import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ownerLabel, resolveActor, sameActor } from "./identity.js";
import { handoverLine, noteLine, renderHandover, renderNote, renderReview } from "./render.js";
import { fileURLToPath } from "node:url";
import { gitToplevel } from "./git.js";
import { normalizeAutoHandover, openStore, Store } from "./store.js";
import { statusText } from "./summary.js";
import type { HandoverStatus, Lock } from "./types.js";
import { renderChecks, runChecks, verdictsFrom } from "./verify.js";
import {
  addTask,
  assertTasksExist,
  getTask,
  linkHandover,
  listTasks,
  readyTasks,
  renderTask,
  reviewAndSync,
  takeTask,
  taskLine,
  updateTask,
} from "./tasks.js";
import { agentStats, renderStats } from "./stats.js";
import { appendSnippet, instructionFiles } from "./snippet.js";
import { openDashboardOnce, writeDashboard } from "./dashboard.js";
import { ensureUiServerDaemon } from "./ui-server.js";

declare const __SHIFT_VERSION__: string;
// injected by esbuild from package.json; "dev" when running from source (tests)
const VERSION = typeof __SHIFT_VERSION__ === "string" ? __SHIFT_VERSION__ : "dev";

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

const text = (t: string): ToolResult => ({ content: [{ type: "text", text: t }] });

function guard<A>(fn: (args: A) => string): (args: A) => ToolResult {
  return (args: A) => {
    try {
      return text(fn(args));
    } catch (err) {
      return { content: [{ type: "text", text: (err as Error).message }], isError: true };
    }
  };
}

const lockLine = (l: Lock, viewer = "") => `${l.path} — ${ownerLabel(l.agent, viewer)}: ${l.reason} (until ${l.expires})`;

/**
 * @param rootsFallback the server started outside any project (desktop apps often spawn it in / or
 *   the home dir): ask the client for its workspace roots and use the first local one.
 */
export function createServer(initialStore: Store, agentOverride?: string, opts: { rootsFallback?: boolean } = {}): McpServer {
  let store = initialStore;
  const server = new McpServer({ name: "shift", version: VERSION });
  // actor = agent name + session (host PID), e.g. "claude#1471"; records keep the plain agent name
  const agent = () => agentOverride ?? resolveActor(server.server.getClientVersion()?.name);
  // every tool call doubles as a heartbeat; presence must never make a tool fail
  let ready: Promise<void> = Promise.resolve();
  if (opts.rootsFallback) {
    let release!: () => void;
    ready = new Promise((r) => (release = r));
    // never hang tools if the client is slow to answer roots/list
    const timer = setTimeout(() => release(), 3000);
    server.server.oninitialized = () => {
      void (async () => {
        try {
          if (server.server.getClientCapabilities()?.roots) {
            const { roots } = await server.server.listRoots();
            const local = roots.map((r) => r.uri).find((u) => u.startsWith("file://"));
            if (local) store = openStore(fileURLToPath(local));
          }
        } catch {
          // keep the startup directory
        } finally {
          clearTimeout(timer);
          release();
        }
      })();
    };
  }
  const g = <A>(fn: (args: A) => string) => {
    const run = guard<A>((args) => {
      try {
        store.touch(agent());
      } catch {}
      return fn(args);
    });
    return async (args: A) => {
      await ready;
      return run(args);
    };
  };

  server.registerTool(
    "shift_init",
    {
      description:
        "Set up shift in this project: create .shift/ and add the protocol block to the instruction files other agents read (default AGENTS.md, plus GEMINI.md if present). Safe to run again. Only run it when the user asks to set up shift.",
      inputSchema: {
        instruction_files: z
          .array(z.string())
          .optional()
          .describe("Files to add the protocol block to, relative to the project root, e.g. ['AGENTS.md', 'GEMINI.md', '.cursor/rules/shift.mdc']. Pass [] for none."),
      },
    },
    g(({ instruction_files }) => {
      const fresh = !store.initialized;
      store.init();
      const files = instruction_files && instruction_files.length === 0 ? [] : instructionFiles(store.root, instruction_files);
      const lines = files.map((f) => appendSnippet(f));
      store.touch(agent(), 0);
      return [`${fresh ? "Created" : "Already had"} ${store.dir}.`, ...lines, "Config: .shift/config.yml"].join("\n");
    }),
  );

  server.registerTool(
    "shift_dashboard",
    {
      description:
        "Open the project's dashboard (.shift/dashboard.html: handovers, tasks, agents, locks, activity). There is one dashboard per project, shared by all agents; it updates itself when any agent changes something. If another agent opened it in the last minute, no second browser tab is opened unless force=true.",
      inputSchema: {
        open: z.boolean().optional().describe("Open it in the default browser (default true)."),
        force: z.boolean().optional().describe("Open a tab even if one was opened in the last minute (the user closed it)."),
      },
    },
    async ({ open, force }: { open?: boolean; force?: boolean }) => {
      await ready;
      try {
        try {
          store.touch(agent());
        } catch {}
        if (!store.initialized) throw new Error("shift: not set up in this project yet; run shift_init first");
        const out = writeDashboard(store);
        if (open === false) return text(`Dashboard written: ${out} (it updates itself; not opened).`);
        const url = await ensureUiServerDaemon(store);
        const target = url ?? out;
        return text(
          openDashboardOnce(store, target, force)
            ? `Opened the dashboard: ${target}. It updates itself whenever any agent changes something.`
            : `The dashboard was opened less than a minute ago, so no second tab was opened: ${target}. It is the same live page for every agent. Pass force=true if the user closed it.`,
        );
      } catch (err) {
        return { content: [{ type: "text", text: (err as Error).message }], isError: true };
      }
    },
  );

  server.registerTool(
    "shift_status",
    {
      description:
        "Overview of the shared project state: handovers waiting for you, unread messages, path locks, recent decisions and activity. Call this at the start of a session.",
      inputSchema: {},
    },
    g(() => statusText(store, agent())),
  );

  server.registerTool(
    "shift_handover_create",
    {
      description:
        "Hand your work over to another agent (or to 'any'). List what you did as separate, checkable claims with evidence (test command, commit, file:line). Give a claim a `cmd` when a shell command proves it (exit 0 = true), so the receiver can run shift_verify. Git branch, HEAD and changed files are attached automatically, and your locks are released unless keep_locks. When auto_handover is 'off' (manual mode), only call this when the user explicitly requests a handover or you are handing work off to another agent.",
      inputSchema: {
        to: z.string().optional().describe("Target agent id (claude, codex, gemini, cursor, ...) or 'all'. Default 'all'."),
        goal: z.string().describe("What the overall task is."),
        done: z
          .array(
            z.object({
              text: z.string(),
              evidence: z.string().optional(),
              cmd: z.string().optional().describe("Shell command run from the project root that proves the claim; exit 0 = true."),
            }),
          )
          .optional()
          .describe("What you finished, one claim per item, each with evidence when possible."),
        not_done: z.array(z.string()).optional().describe("What is unfinished or blocked, and why."),
        next_steps: z.array(z.string()).optional().describe("Concrete next actions for the receiver."),
        risks: z.array(z.string()).optional().describe("Gotchas, fragile spots, assumptions."),
        verification: z.array(z.string()).optional().describe("Commands you ran and their results."),
        files: z.array(z.string()).optional().describe("Extra files worth reading (changed files are added from git)."),
        keep_locks: z.boolean().optional().describe("Keep your locks (default: release them)."),
        tasks: z.array(z.string()).optional().describe("Task ids (tk-...) this handover reports on. Update their status with shift_task_update."),
      },
    },
    g((args) => {
      if (args.tasks?.length) assertTasksExist(store, args.tasks);
      const h = store.createHandover(agent(), args);
      linkHandover(store, agent(), h.id, args.tasks ?? []);
      return `Created ${h.id}.\n\n${renderHandover(h)}`;
    }),
  );

  server.registerTool(
    "shift_handover_list",
    {
      description: "List handovers. By default only those waiting for you.",
      inputSchema: {
        scope: z.enum(["pending", "all", "mine"]).optional().describe("pending (default): waiting for you; mine: ones you wrote; all."),
        status: z.array(z.enum(["open", "acked", "verified", "partial", "disputed", "superseded", "closed"])).optional(),
        limit: z.number().int().positive().optional(),
      },
    },
    g(({ scope, status, limit }) => {
      const me = agent();
      let hs =
        scope === "all"
          ? store.listHandovers({ status: status as HandoverStatus[] | undefined })
          : scope === "mine"
            ? store.listHandovers({ status: status as HandoverStatus[] | undefined }).filter((h) => sameActor(h.from, h.from_instance, me))
            : store.pendingFor(me).filter((h) => !status || (status as string[]).includes(h.status));
      if (limit) hs = hs.slice(-limit);
      return hs.length ? hs.map(handoverLine).join("\n") : "No handovers.";
    }),
  );

  server.registerTool(
    "shift_handover_get",
    { description: "Read one handover in full, including its claims (numbered from 0).", inputSchema: { id: z.string() } },
    g(({ id }) => {
      const h = store.getHandover(id);
      const reviews = h.reviews.map((r) => renderReview(store.getReview(r), h));
      return [renderHandover(h), ...reviews].join("\n\n---\n\n");
    }),
  );

  server.registerTool(
    "shift_handover_ack",
    {
      description: "Take ownership of a handover before working on it, so other agents know it is taken.",
      inputSchema: { id: z.string() },
    },
    g(({ id }) => {
      const h = store.ackHandover(agent(), id);
      return `Acked ${h.id}. Now verify each claim and call shift_review.\n\n${renderHandover(h)}`;
    }),
  );

  server.registerTool(
    "shift_handover_close",
    {
      description: "Close an open or acked handover without leaving it pending.",
      inputSchema: { id: z.string() },
    },
    g(({ id }) => {
      const h = store.closeHandover(agent(), id);
      return `Closed handover ${h.id} (status: ${h.status}).`;
    }),
  );

  server.registerTool(
    "shift_handover_delete",
    {
      description: "Delete a handover by id, or purge all superseded handovers (superseded=true).",
      inputSchema: {
        id: z.string().optional().describe("Handover id to delete."),
        superseded: z.boolean().optional().describe("If true, delete all superseded handovers."),
      },
    },
    g(({ id, superseded }) => {
      if (superseded) {
        const deleted = store.deleteSupersededHandovers(agent());
        return deleted.length
          ? `Deleted ${deleted.length} superseded handover(s): ${deleted.join(", ")}`
          : "No superseded handovers to delete.";
      }
      if (!id) throw new Error("Provide id or set superseded=true.");
      store.deleteHandover(id, agent());
      return `Deleted handover ${id}.`;
    }),
  );

  server.registerTool(
    "shift_review",
    {
      description:
        "Record your verification of a handover's claims. Check each claim yourself (run tests, read the diff) instead of trusting it. Claims you give no verdict for count as unverified. Result: verified (all confirmed), disputed (any disputed) or partial.",
      inputSchema: {
        handover_id: z.string(),
        verdicts: z.array(
          z.object({
            claim: z.number().int().min(0).describe("Claim index from shift_handover_get."),
            verdict: z.enum(["confirmed", "disputed", "unverified"]),
            note: z.string().optional().describe("What you checked and what you found."),
          }),
        ),
        summary: z.string().describe("Overall assessment."),
      },
    },
    g(({ handover_id, verdicts, summary }) => {
      const { review: r, reopened } = reviewAndSync(store, agent(), handover_id, { verdicts, summary });
      const re = reopened.length ? `\nReopened task(s): ${reopened.map((t) => `${t.id} ${t.title}`).join(", ")}` : "";
      return `Review ${r.id}: ${r.result}.${re}\n\n${renderReview(r, store.getHandover(handover_id))}`;
    }),
  );

  server.registerTool(
    "shift_verify",
    {
      description:
        "Run the `cmd` of each claim in a handover and report pass/fail. Only commands matching the project's verify_allow list run automatically; others are listed for you to run with your own shell tool. With record=true, writes a review: exit 0 = confirmed, failure = disputed, not run = unverified. To combine with your own checks, use record=false and pass the verdicts to shift_review.",
      inputSchema: {
        handover_id: z.string(),
        record: z.boolean().optional().describe("Write the results as your review (default false)."),
      },
    },
    g(({ handover_id, record }) => {
      const h = store.getHandover(handover_id);
      const cfg = store.config();
      const results = runChecks(h, store.root, { mode: "allowlist", allow: cfg.verify_allow, timeoutSeconds: cfg.verify_timeout_seconds });
      let out = `Checks for ${h.id}:\n${renderChecks(results)}`;
      const verdicts = verdictsFrom(results);
      if (record) {
        const ran = results.filter((r) => r.ran).length;
        const { review: r, reopened } = reviewAndSync(store, agent(), h.id, {
          verdicts,
          summary: `shift_verify: ran ${ran}/${results.length} claim command(s).`,
        });
        out += `\n\nRecorded review ${r.id}: ${r.result}.${reopened.length ? ` Reopened: ${reopened.map((t) => t.id).join(", ")}` : ""}`;
      } else {
        out += `\n\nSuggested verdicts for shift_review:\n${JSON.stringify(verdicts)}`;
      }
      return out;
    }),
  );

  server.registerTool(
    "shift_compact",
    {
      description:
        "Step 1 of compaction: returns the current project summary plus old reviewed handovers and settled notes that can be folded into it. Write an updated summary (keep: what was built, open issues and disputed claims still unresolved, warnings that still apply; drop noise), then call shift_compact_commit with it and the ids. Decisions are never archived.",
      inputSchema: { keep_last: z.number().int().min(0).optional().describe("Newest items of each kind to keep live (default 5).") },
    },
    g(({ keep_last }) => {
      const c = store.compactCandidates(keep_last ?? 5);
      const ids = [...c.handovers.map((h) => h.id), ...c.notes.map((n) => n.id)];
      if (!ids.length) return "Nothing to compact.";
      const cur = store.summary();
      const reviewsOf = (id: string) => c.reviews.filter((r) => r.handover === id);
      return [
        `## Current summary\n${cur ? cur.text : "_none yet_"}`,
        `## Handovers to fold in (${c.handovers.length})`,
        ...c.handovers.map((h) => [renderHandover(h), ...reviewsOf(h.id).map((r) => renderReview(r, h))].join("\n\n")),
        `## Notes to fold in (${c.notes.length})`,
        ...c.notes.map((n) => `### ${n.id}\n${renderNote(n)}`),
        `## ids\n${JSON.stringify(ids)}`,
      ].join("\n\n---\n\n");
    }),
  );

  server.registerTool(
    "shift_compact_commit",
    {
      description:
        "Step 2 of compaction: save the updated summary (replaces .shift/SUMMARY.md; it must include everything still relevant from the old one) and move the given handovers (with their reviews) and notes to .shift/archive/.",
      inputSchema: {
        summary: z.string().describe("The full new summary in markdown."),
        ids: z.array(z.string()).describe("Ids returned by shift_compact that the summary now covers."),
      },
    },
    g(({ summary, ids }) => {
      const moved = store.compactCommit(agent(), summary, ids);
      return `Summary saved. Archived ${moved.length} file(s).`;
    }),
  );

  const statusEnum = z.enum(["todo", "doing", "blocked", "done", "dropped"]);

  server.registerTool(
    "shift_task_add",
    {
      description:
        "Add a task to the shared board. Split big work into tasks so agents can pick them up in parallel; use depends_on for ordering.",
      inputSchema: {
        title: z.string(),
        description: z.string().optional(),
        depends_on: z.array(z.string()).optional().describe("Task ids that must be done first."),
        owner: z.string().optional().describe("Assign right away (status becomes doing)."),
      },
    },
    g((args) => {
      const t = addTask(store, agent(), args);
      return `Added ${t.id}: ${t.title}`;
    }),
  );

  server.registerTool(
    "shift_task_list",
    {
      description: "List tasks. Default: open ones (todo, doing, blocked). scope=ready shows unowned todo tasks whose dependencies are done.",
      inputSchema: {
        scope: z.enum(["open", "ready", "mine", "all"]).optional(),
        status: z.array(statusEnum).optional(),
      },
    },
    g(({ scope, status }) => {
      const all = listTasks(store);
      const me = agent();
      let ts =
        scope === "all"
          ? all
          : scope === "mine"
            ? all.filter((t) => t.owner === me && ["todo", "doing", "blocked"].includes(t.status))
            : scope === "ready"
              ? readyTasks(store)
              : all.filter((t) => ["todo", "doing", "blocked"].includes(t.status));
      if (status) ts = ts.filter((t) => status.includes(t.status));
      return ts.length ? ts.map((t) => taskLine(t, all)).join("\n") : "No tasks.";
    }),
  );

  server.registerTool(
    "shift_task_get",
    { description: "Read one task with its history and linked handovers.", inputSchema: { id: z.string() } },
    g(({ id }) => renderTask(getTask(store, id))),
  );

  server.registerTool(
    "shift_task_take",
    {
      description: "Take a task: you become its owner and it moves to doing. Fails if another agent owns it or its dependencies are not done, unless force.",
      inputSchema: { id: z.string(), force: z.boolean().optional() },
    },
    g(({ id, force }) => {
      const t = takeTask(store, agent(), id, { force });
      return `Took ${t.id}: ${t.title}`;
    }),
  );

  server.registerTool(
    "shift_task_update",
    {
      description:
        "Change a task: status (todo puts it back on the board unowned; blocked needs a note saying why; done when finished), owner (null to unassign), dependencies, title, description, or just add a note to its history.",
      inputSchema: {
        id: z.string(),
        status: statusEnum.optional(),
        owner: z.string().nullable().optional(),
        note: z.string().optional(),
        depends_on: z.array(z.string()).optional(),
        title: z.string().optional(),
        description: z.string().optional(),
      },
    },
    g(({ id, ...patch }) => {
      const t = updateTask(store, agent(), id, patch);
      return `Updated: ${taskLine(t, listTasks(store))}`;
    }),
  );

  server.registerTool(
    "shift_stats",
    {
      description:
        "Track record per agent across all handovers, including archived ones: claims confirmed / disputed / unverified, dispute rate, reviews given. Use it to decide how closely to check an agent's claims.",
      inputSchema: {},
    },
    g(() => renderStats(agentStats(store))),
  );

  server.registerTool(
    "shift_note",
    {
      description:
        "Leave a note for other agents. kind=decision for choices others must respect, warning for hazards, question to ask (set `to`), answer to reply (set `ref` to the question id). Set `to` (agent id or 'all') to send it as a message.",
      inputSchema: {
        text: z.string(),
        kind: z.enum(["note", "decision", "question", "answer", "warning"]).optional(),
        to: z.string().optional().describe("Recipient agent id, or 'all'. Omit for a plain shared note."),
        files: z.array(z.string()).optional(),
        ref: z.string().optional().describe("Related handover or note id."),
      },
    },
    g((args) => `Saved ${store.addNote(agent(), args).id}.`),
  );

  server.registerTool(
    "shift_inbox",
    { description: "Read unread messages addressed to you (marks them read).", inputSchema: {} },
    g(() => {
      const notes = store.readInbox(agent());
      return notes.length ? notes.map((n) => `## ${n.id}\n${renderNote(n)}`).join("\n\n") : "Inbox empty.";
    }),
  );

  server.registerTool(
    "shift_notes",
    {
      description: "List shared notes, newest last. Filter by kind, e.g. ['decision'] to see project decisions.",
      inputSchema: {
        kind: z.array(z.enum(["note", "decision", "question", "answer", "warning"])).optional(),
        limit: z.number().int().positive().optional().describe("Default 30."),
      },
    },
    g(({ kind, limit }) => {
      const notes = store.listNotes({ kind, limit: limit ?? 30 });
      return notes.length ? notes.map(noteLine).join("\n") : "No notes.";
    }),
  );

  server.registerTool(
    "shift_claim",
    {
      description:
        "Lock files or directories (relative to project root) before editing them, so parallel agents do not collide. Fails if another agent holds an overlapping lock. Release when done.",
      inputSchema: {
        paths: z.array(z.string()).min(1),
        reason: z.string(),
        ttl_minutes: z.number().int().positive().optional(),
      },
    },
    g(({ paths, reason, ttl_minutes }) => {
      const { claimed, conflicts } = store.claim(agent(), paths, reason, ttl_minutes);
      if (conflicts.length)
        throw new Error(`Not claimed. Held by other agents:\n${conflicts.map((l) => lockLine(l, agent())).join("\n")}\nCoordinate with shift_note (to=<agent>).`);
      return `Claimed:\n${claimed.map((l) => lockLine(l, agent())).join("\n")}`;
    }),
  );

  server.registerTool(
    "shift_release",
    { description: "Release your locks. Omit paths to release all of yours.", inputSchema: { paths: z.array(z.string()).optional() } },
    g(({ paths }) => {
      const released = store.release(agent(), paths);
      return released.length ? `Released: ${released.map((l) => l.path).join(", ")}` : "Nothing to release.";
    }),
  );

  server.registerTool(
    "shift_check",
    { description: "Check whether paths are locked by another agent.", inputSchema: { paths: z.array(z.string()).min(1) } },
    g(({ paths }) => {
      const c = store.conflicts(agent(), paths);
      return c.length ? `Locked by others:\n${c.map((l) => lockLine(l, agent())).join("\n")}` : "Free.";
    }),
  );

  server.registerTool(
    "shift_auto_handover",
    {
      description:
        "Get or set automatic handover mode at turn/session end. Omit parameters to inspect; pass mode ('ask', 'draft', 'off', 'auto', 'manual') or enabled (true/false) to update .shift/config.yml.",
      inputSchema: {
        mode: z.enum(["ask", "draft", "off", "auto", "manual", "on"]).optional(),
        enabled: z.boolean().optional(),
      },
    },
    g(({ mode, enabled }) => {
      const target = mode !== undefined ? mode : enabled !== undefined ? (enabled ? "ask" : "off") : undefined;
      if (target === undefined) {
        const current = store.config().auto_handover;
        const envNote = process.env.SHIFT_AUTO_HANDOVER?.trim() ? ` (env SHIFT_AUTO_HANDOVER=${process.env.SHIFT_AUTO_HANDOVER})` : "";
        return `auto_handover: ${current} (${current === "off" ? "manual" : "auto"})${envNote}`;
      }
      const next = store.setConfig({ auto_handover: normalizeAutoHandover(target) });
      return `auto_handover updated to ${next.auto_handover} (${next.auto_handover === "off" ? "manual" : "auto"}).`;
    }),
  );

  return server;
}

export async function runMcp(): Promise<void> {
  // Claude Code exports CLAUDE_PROJECT_DIR; CLIs launch the server in the project dir
  const dir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const store = openStore(dir);
  // started outside any project and no SHIFT_ROOT: ask the client for its workspace instead
  const outside = !process.env.SHIFT_ROOT && !store.initialized && !gitToplevel(dir);
  const server = createServer(store, undefined, { rootsFallback: outside });
  await server.connect(new StdioServerTransport());
}
