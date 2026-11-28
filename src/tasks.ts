import { newId, withMutex, writeAtomic } from "./fsutil.js";
import { agentOf } from "./identity.js";
import { toDoc } from "./render.js";
import type { Store } from "./store.js";
import type { ClaimVerdict, Review, Task, TaskStatus } from "./types.js";

const OPEN: TaskStatus[] = ["todo", "doing", "blocked"];

export function renderTask(t: Task): string {
  const deps = t.depends_on.length ? `\n\nDepends on: ${t.depends_on.join(", ")}` : "";
  const hos = t.handovers.length ? `\n\nHandovers: ${t.handovers.join(", ")}` : "";
  const hist = t.history.map((e) => `- ${e.ts} ${e.agent}: ${e.change}`).join("\n");
  return (
    `# ${t.title}\n\n${t.id} · status **${t.status}**${t.owner ? ` · owner **${t.owner}**` : ""} · created by ${t.created_by}` +
    (t.description ? `\n\n${t.description}` : "") +
    deps +
    hos +
    `\n\n## History\n${hist}`
  );
}

export function taskLine(t: Task, all?: Task[]): string {
  const waiting = all ? unmetDeps(t, all) : [];
  return `${t.id} [${t.status}]${t.owner ? ` @${t.owner}` : ""} ${t.title}${waiting.length ? ` (waits on ${waiting.join(", ")})` : ""}`;
}

function write(store: Store, t: Task): void {
  writeAtomic(store.p("tasks", `${t.id}.md`), toDoc(t, renderTask(t)));
}

export function listTasks(store: Store, filter: { status?: TaskStatus[]; owner?: string } = {}): Task[] {
  return store
    .readAll<Task>("tasks")
    .filter((t) => (!filter.status || filter.status.includes(t.status)) && (!filter.owner || t.owner === filter.owner));
}

export function getTask(store: Store, id: string): Task {
  return store.readOne<Task>("tasks", id);
}

/** Dependencies of `t` that are not done (dropped counts as resolved). */
export function unmetDeps(t: Task, all: Task[]): string[] {
  return t.depends_on.filter((d) => {
    const dep = all.find((x) => x.id === d);
    return !dep || !["done", "dropped"].includes(dep.status);
  });
}

/** Unowned todo tasks whose dependencies are all done. */
export function readyTasks(store: Store): Task[] {
  const all = listTasks(store);
  return all.filter((t) => t.status === "todo" && !t.owner && unmetDeps(t, all).length === 0);
}

function checkDeps(store: Store, id: string | undefined, deps: string[]): void {
  const all = listTasks(store);
  for (const d of deps) {
    if (d === id) throw new Error("shift: a task cannot depend on itself");
    if (!all.some((t) => t.id === d)) throw new Error(`shift: unknown task "${d}" in depends_on`);
  }
  if (!id) return;
  // reject cycles: walk from each new dependency and make sure we never reach `id`
  const graph = new Map(all.map((t) => [t.id, t.id === id ? deps : t.depends_on]));
  const seen = new Set<string>();
  const stack = [...deps];
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === id) throw new Error("shift: depends_on would create a cycle");
    if (seen.has(cur)) continue;
    seen.add(cur);
    stack.push(...(graph.get(cur) ?? []));
  }
}

export function addTask(
  store: Store,
  agent: string,
  input: { title: string; description?: string; depends_on?: string[]; owner?: string },
): Task {
  agent = agentOf(agent);
  store.init();
  return withMutex(store.dir, () => {
    const deps = [...new Set(input.depends_on ?? [])];
    checkDeps(store, undefined, deps);
    const now = store.now();
    const t: Task = {
      id: newId("tk"),
      title: input.title.trim(),
      ...(input.description ? { description: input.description } : {}),
      status: input.owner ? "doing" : "todo",
      ...(input.owner ? { owner: input.owner } : {}),
      created_by: agent,
      created: now,
      updated: now,
      depends_on: deps,
      handovers: [],
      history: [{ ts: now, agent, change: `created${input.owner ? `, assigned to ${input.owner}` : ""}` }],
    };
    if (!t.title) throw new Error("shift: task title is empty");
    write(store, t);
    store.log(agent, "task.add", t.title, t.id);
    return t;
  });
}

/** Take a task: become its owner and set it to doing. Refuses tasks owned by others or with unmet deps. */
export function takeTask(store: Store, agent: string, id: string, opts: { force?: boolean } = {}): Task {
  agent = agentOf(agent);
  return withMutex(store.dir, () => {
    const t = getTask(store, id);
    if (!OPEN.includes(t.status)) throw new Error(`shift: task ${id} is ${t.status}`);
    if (t.owner && t.owner !== agent && !opts.force) throw new Error(`shift: task ${id} is owned by ${t.owner}`);
    const waiting = unmetDeps(t, listTasks(store));
    if (waiting.length && !opts.force) throw new Error(`shift: task ${id} waits on ${waiting.join(", ")}`);
    const prev = t.owner;
    t.owner = agent;
    t.status = "doing";
    t.updated = store.now();
    t.history.push({ ts: t.updated, agent, change: prev && prev !== agent ? `took over from ${prev}` : "took it" });
    write(store, t);
    store.log(agent, "task.take", t.title, t.id);
    return t;
  });
}

export function updateTask(
  store: Store,
  agent: string,
  id: string,
  patch: { status?: TaskStatus; owner?: string | null; note?: string; depends_on?: string[]; title?: string; description?: string },
): Task {
  agent = agentOf(agent);
  return withMutex(store.dir, () => {
    const t = getTask(store, id);
    const changes: string[] = [];
    if (patch.title !== undefined && patch.title.trim() && patch.title !== t.title) {
      t.title = patch.title.trim();
      changes.push("renamed");
    }
    if (patch.description !== undefined) {
      t.description = patch.description;
      changes.push("description updated");
    }
    if (patch.depends_on) {
      const deps = [...new Set(patch.depends_on)];
      checkDeps(store, id, deps);
      t.depends_on = deps;
      changes.push(`depends on ${deps.join(", ") || "nothing"}`);
    }
    if (patch.owner !== undefined && (patch.owner ?? undefined) !== t.owner) {
      if (patch.owner) t.owner = patch.owner;
      else delete t.owner;
      changes.push(patch.owner ? `assigned to ${patch.owner}` : "unassigned");
    }
    if (patch.status && patch.status !== t.status) {
      changes.push(`${t.status} → ${patch.status}`);
      t.status = patch.status;
      if (patch.status === "todo" && !patch.owner) delete t.owner;
    }
    if (patch.note) changes.push(`note: ${patch.note}`);
    if (!changes.length) return t;
    t.updated = store.now();
    t.history.push({ ts: t.updated, agent, change: changes.join("; ") });
    write(store, t);
    store.log(agent, "task.update", `${t.title}: ${changes.join("; ")}`, t.id);
    return t;
  });
}

/** Record that handover `hoId` reports on these tasks. */
export function linkHandover(store: Store, agent: string, hoId: string, ids: string[]): void {
  agent = agentOf(agent);
  if (!ids.length) return;
  withMutex(store.dir, () => {
    for (const id of ids) {
      const t = getTask(store, id);
      if (!t.handovers.includes(hoId)) t.handovers.push(hoId);
      t.updated = store.now();
      t.history.push({ ts: t.updated, agent, change: `handover ${hoId}` });
      write(store, t);
    }
  });
}

/** Fail early, before a handover is written, if it names unknown tasks. */
export function assertTasksExist(store: Store, ids: string[]): void {
  for (const id of ids) getTask(store, id);
}

/**
 * Review a handover and keep the board honest: tasks the handover reported on that were marked done
 * go back to doing (owner kept, else the handover author) when the review disputes a claim.
 */
export function reviewAndSync(
  store: Store,
  agent: string,
  id: string,
  input: { verdicts: ClaimVerdict[]; summary: string },
): { review: Review; reopened: Task[] } {
  const review = store.reviewHandover(agent, id, input); // full actor: the own-handover check needs the session
  agent = agentOf(agent);
  if (review.result !== "disputed") return { review, reopened: [] };
  const h = store.getHandover(id);
  const reopened = withMutex(store.dir, () =>
    (h.tasks ?? []).flatMap((tid) => {
      let t: Task;
      try {
        t = getTask(store, tid);
      } catch {
        return []; // task deleted by hand
      }
      if (t.status !== "done") return [];
      t.status = "doing";
      t.owner = t.owner ?? h.from;
      t.updated = store.now();
      t.history.push({ ts: t.updated, agent, change: `done → doing: handover ${id} disputed (${review.id})` });
      write(store, t);
      store.log(agent, "task.reopen", `${t.title}: handover ${id} disputed`, t.id);
      return [t];
    }),
  );
  return { review, reopened };
}
