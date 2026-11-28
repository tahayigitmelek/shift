import { handoverLine, noteLine } from "./render.js";
import { actorLabels, agentOf, sameActor } from "./identity.js";
import { Store } from "./store.js";
import { listTasks, readyTasks, taskLine } from "./tasks.js";

/** Plain-text overview for `agent`: what is waiting for it and what others are doing. */
export function statusText(store: Store, agent: string): string {
  if (!store.initialized) return `shift: not set up in ${store.root} yet. Run /shift:init (or the shift_init tool) to set it up; any first write also creates .shift/.`;
  const pending = store.pendingFor(agent);
  const unread = store.unreadFor(agent);
  const locks = store.locks();
  // `agent` is an actor id ("claude#1471"): other sessions of the same AI count as other agents
  const others = locks.filter((l) => !Store.mine(l, agent));
  const mine = locks.filter((l) => Store.mine(l, agent));
  const disputedMine = store
    .listHandovers({ status: ["disputed", "partial"] })
    .filter((h) => sameActor(h.from, h.from_instance, agent));
  const labels = actorLabels([agent, ...Object.keys(store.sessions()), ...locks.map((l) => l.agent)]);
  const label = (a: string) => labels.get(a) ?? agentOf(a);
  const decisions = store.listNotes({ kind: ["decision"], limit: 5 });
  const events = store.events(8);

  const out: string[] = [`shift · you are "${label(agent)}" · root ${store.root}${store.work !== store.root ? ` · worktree ${store.work}` : ""}`];
  const summary = store.summary();
  if (summary) {
    const max = 3000;
    const text = summary.text.length > max ? summary.text.slice(0, max) + "\n… (truncated; full text in .shift/SUMMARY.md)" : summary.text;
    out.push(`\nProject summary (updated ${summary.updated} by ${summary.by}):\n${text}`);
  }
  const section = (title: string, lines: string[]) => {
    if (lines.length) out.push(`\n${title}:\n${lines.map((l) => `  - ${l}`).join("\n")}`);
  };
  const active = store.activeAgents().filter((a) => a.agent !== agent);
  section("Other agents active recently", active.map((a) => `${label(a.agent)} (last seen ${a.last_seen})`));
  section("Handovers waiting for you (ack, then review each claim)", pending.map(handoverLine));
  section("Your handovers that were disputed / only partly verified", disputedMine.map(handoverLine));
  section("Unread messages for you (read with shift_inbox)", unread.map(noteLine));
  const tasks = listTasks(store);
  section("Your open tasks", tasks.filter((t) => t.owner === agentOf(agent) && ["doing", "blocked", "todo"].includes(t.status)).map((t) => taskLine(t, tasks)));
  const ready = readyTasks(store);
  section(
    "Tasks ready to take (shift_task_take)",
    ready.slice(0, 5).map((t) => taskLine(t)).concat(ready.length > 5 ? [`… and ${ready.length - 5} more (shift_task_list scope=ready)`] : []),
  );
  section("Paths locked by other agents (do not edit)", others.map((l) => `${l.path} — ${label(l.agent)}: ${l.reason} (until ${l.expires})`));
  section("Your locks", mine.map((l) => `${l.path} — ${l.reason} (until ${l.expires})`));
  section("Recent decisions", decisions.map(noteLine));
  section("Recent activity", events.map((e) => `${e.ts} ${e.agent} ${e.type}${e.ref ? ` ${e.ref}` : ""}: ${e.summary}`));
  const c = store.compactCandidates();
  const piled = c.handovers.length + c.notes.length;
  if (piled >= store.config().compact_threshold)
    out.push(`\n${piled} old handovers/notes can be folded into the summary: run shift_compact when you have a moment.`);
  if (out.length === 1) out.push("\nNothing pending.");
  return out.join("\n");
}
