import { spawn } from "node:child_process";
import path from "node:path";
import { writeAtomic } from "./fsutil.js";
import { agentStats } from "./stats.js";
import type { Store } from "./store.js";
import { listTasks, unmetDeps } from "./tasks.js";
import type { Handover, Review, Task, TaskStatus } from "./types.js";

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const time = (iso?: string) => (iso ? `<time datetime="${esc(iso)}">${esc(iso.replace("T", " ").slice(0, 16))}</time>` : "");

const pill = (s: string) => `<span class="pill ${esc(s)}">${esc(s)}</span>`;

function handoverCard(h: Handover, reviews: Map<string, Review>): string {
  const claims = h.done
    .map((c, i) => {
      const latest = h.reviews.map((id) => reviews.get(id)).filter(Boolean).at(-1);
      const v = latest?.verdicts.find((x) => x.claim === i);
      return `<li>${v ? pill(v.verdict) : ""} ${esc(c.text)}${c.evidence ? `<div class="sub">evidence: ${esc(c.evidence)}</div>` : ""}${
        c.cmd ? `<div class="sub"><code>${esc(c.cmd)}</code></div>` : ""
      }${v?.note ? `<div class="sub note">${esc(v.note)}</div>` : ""}</li>`;
    })
    .join("");
  const list = (title: string, items: string[]) =>
    items.length ? `<h4>${title}</h4><ul>${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>` : "";
  const g = h.git;
  return `<details class="card">
  <summary>${pill(h.status)} <b>${esc(h.from)}</b> → <b>${esc(h.to)}</b> · ${esc(h.goal.split("\n")[0])} <span class="muted">${time(h.created)} · ${h.done.length} claim(s)</span></summary>
  <div class="body">
    <p class="muted">${esc(h.id)}${g?.branch ? ` · branch <code>${esc(g.branch)}</code>` : ""}${g?.head ? ` · <code>${esc(g.head.slice(0, 10))}</code>` : ""}${
      h.acked_by ? ` · acked by ${esc(h.acked_by)}` : ""
    }</p>
    <p>${esc(h.goal)}</p>
    ${h.done.length ? `<h4>Claims</h4><ol start="0">${claims}</ol>` : ""}
    ${list("Not done", h.not_done)}${list("Next steps", h.next_steps)}${list("Risks", h.risks)}${list("Files", h.files)}${list("Tasks", h.tasks ?? [])}
  </div>
</details>`;
}

function taskColumn(status: TaskStatus, tasks: Task[], all: Task[]): string {
  const items = tasks
    .map((t) => {
      const waits = unmetDeps(t, all);
      return `<li class="task"><b>${esc(t.title)}</b><div class="sub">${esc(t.id)}${t.owner ? ` · @${esc(t.owner)}` : ""}${
        waits.length ? ` · waits on ${waits.length}` : ""
      }</div></li>`;
    })
    .join("");
  return `<div class="col"><h3>${pill(status)} <span class="muted">${tasks.length}</span></h3><ul>${items}</ul></div>`;
}

/** Self-contained HTML snapshot of the project state. */
export function renderDashboard(store: Store, opts: { refreshSeconds?: number } = {}): string {
  const handovers = store.readAll<Handover>("handovers").reverse();
  const reviews = new Map(store.readAll<Review>("reviews", { archived: true }).map((r) => [r.id, r]));
  const tasks = listTasks(store);
  const locks = store.locks();
  const active = store.activeAgents();
  const stats = agentStats(store);
  const events = store.events(40).reverse();
  const summary = store.summary();
  const notes = store.listNotes({ limit: 20 }).reverse();
  const open = handovers.filter((h) => h.status === "open" || h.status === "acked").length;
  const disputed = handovers.filter((h) => h.status === "disputed").length;
  const statuses: TaskStatus[] = ["todo", "doing", "blocked", "done"];

  const tiles = [
    ["open handovers", open],
    ["disputed", disputed],
    ["tasks in progress", tasks.filter((t) => t.status === "doing").length],
    ["locks", locks.length],
    ["active agents", active.length],
  ]
    .map(([k, v]) => `<div class="tile"><div class="num">${v}</div><div class="muted">${k}</div></div>`)
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${opts.refreshSeconds ? `<meta http-equiv="refresh" content="${opts.refreshSeconds}">` : ""}
<title>shift · ${esc(store.root.split(/[\\/]/).pop())}</title>
<style>
:root { --bg:#fafaf9; --fg:#1c1917; --muted:#78716c; --card:#fff; --line:#e7e5e4; --code:#f5f5f4;
  --open:#2563eb; --acked:#7c3aed; --verified:#16a34a; --partial:#d97706; --disputed:#dc2626;
  --todo:#64748b; --doing:#2563eb; --blocked:#dc2626; --done:#16a34a; --dropped:#a8a29e; --confirmed:#16a34a; --unverified:#d97706; }
@media (prefers-color-scheme: dark) { :root { --bg:#0c0a09; --fg:#f5f5f4; --muted:#a8a29e; --card:#1c1917; --line:#292524; --code:#292524; } }
* { box-sizing: border-box; }
body { margin:0; font:14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--fg); }
main { max-width:1200px; margin:0 auto; padding:24px; }
header { display:flex; justify-content:space-between; align-items:baseline; gap:16px; flex-wrap:wrap; }
h1 { font-size:20px; margin:0; } h2 { font-size:15px; margin:28px 0 10px; text-transform:uppercase; letter-spacing:.04em; color:var(--muted); }
h3 { font-size:14px; margin:0 0 8px; } h4 { margin:12px 0 4px; font-size:13px; }
.muted, .sub { color:var(--muted); } .sub { font-size:12px; }
code { background:var(--code); padding:1px 5px; border-radius:4px; font-size:12px; }
.tiles { display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:12px; margin-top:16px; }
.tile, .card, .col, table, .summary { background:var(--card); border:1px solid var(--line); border-radius:10px; }
.tile { padding:14px 16px; } .num { font-size:26px; font-weight:600; font-variant-numeric:tabular-nums; }
.card { margin-bottom:8px; } .card summary { padding:10px 14px; cursor:pointer; } .card .body { padding:0 16px 12px; border-top:1px solid var(--line); }
.pill { display:inline-block; padding:0 8px; border-radius:999px; font-size:11px; font-weight:600; color:#fff; background:var(--muted); vertical-align:1px; }
${["open", "acked", "verified", "partial", "disputed", "todo", "doing", "blocked", "done", "dropped", "confirmed", "unverified"]
  .map((s) => `.pill.${s} { background:var(--${s}); }`)
  .join("\n")}
.board { display:grid; grid-template-columns:repeat(4, 1fr); gap:12px; } .col { padding:12px; } .col ul { list-style:none; margin:0; padding:0; }
.task { padding:8px 0; border-top:1px solid var(--line); } .task:first-child { border-top:0; }
table { width:100%; border-collapse:separate; border-spacing:0; overflow:hidden; } th, td { text-align:left; padding:8px 12px; border-top:1px solid var(--line); }
th { border-top:0; color:var(--muted); font-weight:500; font-size:12px; } td.n { font-variant-numeric:tabular-nums; text-align:right; } th.n { text-align:right; }
.grid2 { display:grid; grid-template-columns:1fr 1fr; gap:16px; } .summary { padding:12px 16px; white-space:pre-wrap; }
ul.events { list-style:none; padding:0; margin:0; } ul.events li { padding:4px 0; border-top:1px solid var(--line); font-size:13px; }
.note { color:var(--disputed); }
@media (max-width: 800px) { .board, .grid2 { grid-template-columns:1fr; } }
</style>
</head>
<body><main>
<header><div><h1>shift · ${esc(store.root.split(/[\\/]/).pop())}</h1><div class="sub">${esc(store.root)}</div></div><span class="muted">generated ${time(new Date().toISOString())} UTC${
    opts.refreshSeconds ? ` · refreshes every ${opts.refreshSeconds}s` : ""
  }</span></header>
<div class="tiles">${tiles}</div>
${summary ? `<h2>Project summary</h2><div class="summary">${esc(summary.text)}</div>` : ""}
<h2>Handovers</h2>
${handovers.length ? handovers.map((h) => handoverCard(h, reviews)).join("\n") : `<p class="muted">No handovers yet.</p>`}
<h2>Tasks</h2>
<div class="board">${statuses.map((s) => taskColumn(s, tasks.filter((t) => t.status === s), tasks)).join("")}</div>
<div class="grid2">
<div><h2>Agents</h2>
<table><tr><th>agent</th><th class="n">handovers</th><th class="n">confirmed</th><th class="n">disputed</th><th class="n">dispute rate</th><th>last seen</th></tr>
${stats
  .map((s) => {
    const seen = store.presence()[s.agent]?.last_seen;
    return `<tr><td>${esc(s.agent)}</td><td class="n">${s.handovers}</td><td class="n">${s.confirmed}</td><td class="n">${s.disputed}</td><td class="n">${
      s.dispute_rate === undefined ? "–" : Math.round(s.dispute_rate * 100) + "%"
    }</td><td>${time(seen)}</td></tr>`;
  })
  .join("")}
</table>
<h2>Locks</h2>
${
  locks.length
    ? `<table><tr><th>path</th><th>agent</th><th>reason</th><th>until</th></tr>${locks
        .map((l) => `<tr><td><code>${esc(l.path)}</code></td><td>${esc(l.agent)}${l.auto ? ` <span class="muted">auto</span>` : ""}</td><td>${esc(l.reason)}</td><td>${time(l.expires)}</td></tr>`)
        .join("")}</table>`
    : `<p class="muted">No locks.</p>`
}
<h2>Notes</h2>
${
  notes.length
    ? `<ul class="events">${notes.map((n) => `<li>${pill(n.kind)} <b>${esc(n.author)}</b>${n.to ? ` → ${esc(n.to)}` : ""}: ${esc(n.text.split("\n")[0])} <span class="muted">${time(n.created)}</span></li>`).join("")}</ul>`
    : `<p class="muted">No notes.</p>`
}
</div>
<div><h2>Activity</h2>
<ul class="events">${events.map((e) => `<li><span class="muted">${time(e.ts)}</span> <b>${esc(e.agent)}</b> ${esc(e.type)} ${esc(e.summary)}</li>`).join("")}</ul>
</div>
</div>
</main></body></html>
`;
}

/** Write the dashboard (default .shift/dashboard.html) and return its path. */
export function writeDashboard(store: Store, opts: { out?: string; refreshSeconds?: number } = {}): string {
  const out = path.resolve(opts.out ?? path.join(store.dir, "dashboard.html"));
  writeAtomic(out, renderDashboard(store, { refreshSeconds: opts.refreshSeconds }));
  return out;
}

/** Open a file with the desktop's default app. Best effort, never throws. */
export function openFile(file: string): void {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [file]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", file]] : ["xdg-open", [file]];
  try {
    const child = spawn(cmd, args as string[], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    // no desktop: the caller still prints the path
  }
}
