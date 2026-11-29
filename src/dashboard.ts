import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { writeAtomic } from "./fsutil.js";
import { actorLabels, agentOf } from "./identity.js";
import { icon, type IconName, MARK, pixelSvg, wordmark } from "./pixel.js";
import { agentStats } from "./stats.js";
import { Store } from "./store.js";
import { listTasks, unmetDeps } from "./tasks.js";
import type { Handover, Review, Task, TaskStatus } from "./types.js";

/*
 * Shift UI design system (README "Design"): charcoal surfaces, 1px borders, 0-2px radius,
 * monospace type, pixel-art icons and wordmark, lime (#D6FF72) only for active / primary states,
 * red only for error states (disputed, blocked, warnings).
 */

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const time = (iso?: string) => (iso ? `<time datetime="${esc(iso)}">${esc(iso.replace("T", " ").slice(0, 16))}</time>` : "–");

type Tone = "active" | "error" | "done" | "idle";

/** Status → visual tone. active = lime, error = red, done = primary text, idle = secondary text. */
const TONE: Record<string, Tone> = {
  open: "active",
  acked: "active",
  doing: "active",
  question: "active",
  verified: "done",
  done: "done",
  confirmed: "done",
  decision: "done",
  disputed: "error",
  blocked: "error",
  superseded: "idle",
  closed: "done",
  auto: "idle",
  warning: "error",
};

const tag = (label: string, tone: Tone = TONE[label] ?? "idle") => `<span class="tag ${tone}">${esc(label)}</span>`;

function emptyState(text: string, hint?: string, attrs = ""): string {
  return `<div class="empty"${attrs}>${icon("empty", 24)}<p>${esc(text)}</p>${hint ? `<p class="dim">${hint}</p>` : ""}</div>`;
}

function sectionHead(id: string, title: string, ico: IconName, count?: number, extra = ""): string {
  return `<div class="head"><h2 id="${id}">${icon(ico, 14)}<span>${esc(title)}</span>${
    count === undefined ? "" : `<span class="count">${count}</span>`
  }</h2>${extra}</div>`;
}

function handoverCard(h: Handover, reviews: Map<string, Review>, interactive = false): string {
  const latest = h.reviews.map((id) => reviews.get(id)).filter((r): r is Review => !!r).at(-1);
  const claims = h.done
    .map((c, i) => {
      const v = latest?.verdicts.find((x) => x.claim === i);
      return `<li><span class="idx">${i}</span><div>${v ? tag(v.verdict) + " " : ""}${esc(c.text)}${
        c.evidence ? `<div class="dim">evidence: ${esc(c.evidence)}</div>` : ""
      }${c.cmd ? `<div><code>$ ${esc(c.cmd)}</code></div>` : ""}${v?.note ? `<div class="err-text">${esc(v.note)}</div>` : ""}</div></li>`;
    })
    .join("");
  const list = (title: string, items: string[]) =>
    items.length ? `<h4>${title}</h4><ul class="plain">${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>` : "";
  const g = h.git;
  const meta = [
    esc(h.id),
    g?.branch ? `branch <code>${esc(g.branch)}</code>` : "",
    g?.head ? `<code>${esc(g.head.slice(0, 8))}</code>` : "",
    h.acked_by ? `acked by ${esc(h.acked_by)}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const search = [h.id, h.from, h.to, h.goal, ...h.done.map((c) => c.text), ...(h.tasks ?? [])].join(" ").toLowerCase();
  return `<details class="card ho" data-id="${esc(h.id)}" data-status="${esc(h.status)}" data-text="${esc(search)}">
<summary><span class="row"><span class="tog" aria-hidden="true"></span>${tag(h.status)}${h.auto ? tag("auto") : ""}<span class="who"><b>${esc(h.from)}</b> → <b>${esc(h.to)}</b></span><span class="goal">${esc(
    h.goal.split("\n")[0],
  )}</span></span><span class="dim nowrap">${time(h.created)} · ${h.done.length} claim${h.done.length === 1 ? "" : "s"}</span></summary>
<div class="body">
<p class="dim">${meta}</p>
${h.goal.includes("\n") ? `<p>${esc(h.goal)}</p>` : ""}
${h.done.length ? `<h4>Claims</h4><ol class="claims">${claims}</ol>` : ""}
${list("Deleted", g?.deleted ?? [])}${list("Not done", h.not_done)}${list("Next steps", h.next_steps)}${list("Risks", h.risks)}${list("Verification", h.verification)}${list(
    "Files",
    h.files,
  )}${list("Commits", g?.commits ?? [])}${list("Tasks", h.tasks ?? [])}
${
  latest
    ? `<h4>Review</h4><p>${tag(latest.result)} by ${esc(latest.reviewer)} · ${time(latest.created)}</p>${
        latest.summary ? `<p class="dim">${esc(latest.summary)}</p>` : ""
      }`
    : ""
}
${
  interactive
    ? `<div class="ho-actions">${
        h.status === "open" || h.status === "acked"
          ? `<button type="button" class="btn" data-ho-action="close" data-id="${esc(h.id)}">Close handover</button>`
          : ""
      }<button type="button" class="btn danger" data-ho-action="delete" data-id="${esc(h.id)}">Delete</button></div>`
    : ""
}
</div>
</details>`;
}

function taskColumn(status: TaskStatus, tasks: Task[], all: Task[]): string {
  const items = tasks.length
    ? tasks
        .map((t) => {
          const waits = unmetDeps(t, all);
          const meta = [t.owner ? `@${esc(t.owner)}` : "", waits.length ? `waits on ${waits.length}` : ""].filter(Boolean).join(" · ");
          return `<li class="task ${TONE[status] ?? "idle"}"><b>${esc(t.title)}</b><span class="dim">${esc(t.id)}</span>${
            meta ? `<span class="dim">${meta}</span>` : ""
          }</li>`;
        })
        .join("")
    : `<li class="none dim">—</li>`;
  return `<div class="col"><h3>${tag(status)}<span class="count">${tasks.length}</span></h3><ul class="scroll" data-scroll="tasks-${status}">${items}</ul></div>`;
}

const COMMANDS: Array<[string, IconName, string]> = [
  ["/shift:init", "terminal", "Set up shift in a project"],
  ["/shift:plan", "task", "Split work into tasks"],
  ["/shift:handover", "handover", "Hand work over with claims"],
  ["/shift:review", "alert", "Verify a pending handover"],
  ["/shift:tasks", "summary", "Show the task board"],
  ["/shift:status", "activity", "What is waiting for you"],
];

const CSS = `
:root {
  --bg:#111318; --surface:#20232A; --line:#34363D; --text:#F4F4F5; --dim:#9699A3; --lime:#D6FF72; --err:#FF6B6B;
  --mono: ui-monospace, "JetBrains Mono", "SF Mono", "Cascadia Mono", Menlo, Consolas, "Liberation Mono", monospace;
  --gap: 12px;
}
* { box-sizing: border-box; }
html { background: var(--bg); }
body { margin: 0; color: var(--text); font: 13px/1.55 var(--mono); -webkit-font-smoothing: antialiased; }
.px { display: inline-block; vertical-align: -2px; flex: none; }
code { font-family: var(--mono); font-size: 12px; color: var(--text); background: var(--bg); border: 1px solid var(--line); padding: 0 4px; border-radius: 2px; }
h2, h3, h4 { margin: 0; font-weight: 600; }
h4 { margin: 14px 0 6px; font-size: 11px; color: var(--dim); text-transform: uppercase; letter-spacing: .08em; }
p { margin: 6px 0; }
.dim { color: var(--dim); }
.nowrap { white-space: nowrap; }
.err-text { color: var(--err); }

.wrap { max-width: 1240px; margin: 0 auto; padding: 0 16px 48px; }
header { position: sticky; top: 0; z-index: 2; background: var(--bg); border-bottom: 1px solid var(--line); }
.bar { max-width: 1240px; margin: 0 auto; padding: 10px 16px; display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
.brand { display: flex; align-items: center; gap: 10px; }
.brand .mark { color: var(--lime); }
.project { color: var(--dim); border-left: 1px solid var(--line); padding-left: 14px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.spacer { flex: 1; }
.status { display: inline-flex; align-items: center; gap: 8px; padding: 3px 8px; border: 1px solid var(--line); border-radius: 2px; color: var(--dim); }
.status .dot { width: 8px; height: 8px; background: var(--dim); }
.status.live { color: var(--lime); border-color: var(--lime); }
.status.live .dot { background: var(--lime); animation: blink 1.2s steps(1) infinite; }
@keyframes blink { 50% { opacity: .2; } }
@media (prefers-reduced-motion: reduce) { .status.live .dot { animation: none; } * { transition: none !important; } }

section { margin-top: 28px; min-width: 0; }
.head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 10px; padding-bottom: 8px; border-bottom: 1px dashed var(--line); }
h2 { display: flex; align-items: center; gap: 8px; font-size: 12px; text-transform: uppercase; letter-spacing: .12em; }
h2 .px { color: var(--dim); }
.count { color: var(--dim); font-weight: 400; margin-left: 4px; }
.grid { display: grid; gap: var(--gap); }
.stats { grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); margin-top: 20px; }
.two { grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 20px; }
.board { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.tools { grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); }
@media (max-width: 960px) { .board { grid-template-columns: repeat(2, minmax(0, 1fr)); } .two { grid-template-columns: 1fr; } }
@media (max-width: 560px) {
  .board { grid-template-columns: 1fr; } .project { display: none; }
  .wrap, .bar { padding-left: 12px; padding-right: 12px; }
  .card .body { padding-left: 14px; } .settings summary span, .hbtn span { display: none; }
  #ho-list { max-height: 60vh; } .col ul.scroll, .feed.scroll, .tablebox.scroll { max-height: 50vh; }
  .card summary { flex-direction: column; align-items: stretch; gap: 6px; }
  .card .row { flex-wrap: wrap; row-gap: 6px; }
  .card .goal { flex-basis: 100%; white-space: normal; padding-left: 20px; }
  .card summary > .dim { padding-left: 20px; white-space: normal; align-self: flex-start; text-align: left; }
  .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .stat { padding: 10px; gap: 10px; }
}

.stat, .card, .col, .tool, .tablebox, .empty, .summary, .feed { background: var(--surface); border: 1px solid var(--line); border-radius: 2px; }
.stat { display: flex; gap: 12px; align-items: center; padding: 12px 14px; overflow: hidden; }
.stat > div { min-width: 0; flex: 1; }
.stat .px { color: var(--dim); flex: none; }
.stat .num { font-size: 22px; font-weight: 700; line-height: 1.1; font-variant-numeric: tabular-nums; }
.stat.active { border-color: var(--lime); }
.stat.active .px, .stat.active .num { color: var(--lime); }
.who-list { display: flex; flex-wrap: wrap; gap: 4px 10px; margin-top: 4px; font-size: 12px; color: var(--text); max-width: 100%; }
.who-list > span { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.who-list .sq { margin-right: 5px; }
.stat.error .px, .stat.error .num { color: var(--err); }
.summary { padding: 12px 14px; white-space: pre-wrap; }

.tag { display: inline-block; padding: 0 6px; border: 1px solid var(--line); border-radius: 2px; font-size: 11px; line-height: 18px; text-transform: uppercase; letter-spacing: .06em; color: var(--dim); white-space: nowrap; }
.tag.active { color: var(--bg); background: var(--lime); border-color: var(--lime); }
.tag.error { color: var(--err); border-color: var(--err); }
.tag.done { color: var(--text); border-color: var(--text); }

.card summary, .chip, .tool, button { cursor: pointer; }
.card, .tool { transition: transform 80ms steps(2), box-shadow 80ms steps(2); }
.card:hover, .tool:hover { transform: translate(-2px, -2px); box-shadow: 2px 2px 0 var(--line); }
:focus-visible { outline: 2px solid var(--lime); outline-offset: 2px; }
.card summary:focus-visible { outline-offset: -2px; }
button:disabled { opacity: .4; cursor: not-allowed; }

.card { margin-bottom: 8px; }
.card summary { list-style: none; display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 12px; flex-wrap: wrap; }
.card summary::-webkit-details-marker { display: none; }
.tog { width: 10px; flex: none; color: var(--dim); }
.tog::before { content: "+"; }
.card[open] .tog::before { content: "-"; color: var(--lime); }
.card[open] { border-color: var(--dim); }
.card .row { display: flex; align-items: center; gap: 10px; flex: 1; min-width: 0; }
.card .who { white-space: nowrap; }
.card .goal { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.card .body { padding: 4px 14px 14px 34px; border-top: 1px dashed var(--line); overflow-wrap: anywhere; }
.claims { list-style: none; padding: 0; margin: 0; }
.claims li { display: flex; gap: 10px; padding: 6px 0; border-top: 1px solid var(--line); }
.claims li:first-child { border-top: 0; }
.idx { color: var(--dim); min-width: 18px; }
ul.plain { margin: 0; padding-left: 18px; list-style: square; }
ul.plain li::marker { color: var(--line); }

.toolbar { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.field { display: flex; align-items: center; gap: 6px; background: var(--bg); border: 1px solid var(--line); border-radius: 2px; padding: 0 8px; color: var(--dim); }
.field:focus-within { border-color: var(--lime); color: var(--lime); }
.field input { background: transparent; border: 0; outline: 0; color: var(--text); font: inherit; padding: 4px 0; width: 170px; max-width: 46vw; }
.field input::placeholder { color: var(--dim); }
.chip { background: var(--bg); color: var(--dim); border: 1px solid var(--line); border-radius: 2px; font: inherit; font-size: 11px; text-transform: uppercase; letter-spacing: .06em; padding: 3px 8px; }
.chip:hover { color: var(--text); border-color: var(--dim); }
.chip[aria-pressed="true"] { color: var(--bg); background: var(--lime); border-color: var(--lime); }
#nomatch { display: none; }

.col { padding: 10px; min-width: 0; }
.col h3 { display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px; }
.col ul { list-style: none; margin: 0; padding: 0; }
.task { display: flex; flex-direction: column; gap: 2px; padding: 8px 8px 8px 10px; margin-top: 6px; background: var(--bg); border: 1px solid var(--line); border-left-width: 3px; border-radius: 2px; overflow-wrap: anywhere; }
.task.active { border-left-color: var(--lime); }
.task.error { border-left-color: var(--err); }
.task.done b { color: var(--dim); text-decoration: line-through; text-decoration-color: var(--line); }
.none { padding: 8px 0; }

.tablebox { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 7px 10px; border-top: 1px solid var(--line); white-space: nowrap; }
tr:first-child th { border-top: 0; }
th { color: var(--dim); font-weight: 400; font-size: 11px; text-transform: uppercase; letter-spacing: .06em; }
.n { text-align: right; font-variant-numeric: tabular-nums; }
.on { color: var(--lime); }
.sq { display: inline-block; width: 8px; height: 8px; margin-right: 8px; background: var(--line); }
.sq.on { background: var(--lime); }

.feed { list-style: none; margin: 0; padding: 0 12px; }
.feed li { padding: 7px 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
.feed li:first-child { border-top: 0; }

.tool { display: flex; gap: 12px; align-items: flex-start; text-align: left; width: 100%; padding: 12px; color: var(--text); font: inherit; }
.tool .px { color: var(--lime); margin-top: 2px; }
.tool b { display: block; }
.tool .done-msg { display: none; color: var(--lime); }
.tool.copied { border-color: var(--lime); }
.tool.copied .done-msg { display: inline; }
.tool.copied .hint { display: none; }

/* long lists scroll inside their box instead of growing the page */
.scroll { overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--line) transparent; }
#ho-list { max-height: 520px; padding-right: 4px; }
.col ul.scroll { max-height: 380px; padding-right: 2px; }
.feed.scroll { max-height: 420px; }
.tablebox.scroll { max-height: 340px; }
.tablebox th { position: sticky; top: 0; z-index: 1; background: var(--surface); box-shadow: inset 0 -1px 0 var(--line); }
.scroll::-webkit-scrollbar { width: 8px; height: 8px; }
.scroll::-webkit-scrollbar-track { background: transparent; }
.scroll::-webkit-scrollbar-thumb { background: var(--line); border-radius: 0; }
.scroll::-webkit-scrollbar-thumb:hover { background: var(--dim); }
.scroll::-webkit-scrollbar-corner { background: transparent; }

.cfg-form { display: flex; flex-direction: column; gap: 8px; min-width: 240px; }
.cfg-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.cfg-row label { color: var(--dim); font-size: 12px; }
.cfg-row select, .cfg-row input[type="number"] { background: var(--bg); color: var(--text); border: 1px solid var(--line); border-radius: 2px; font: inherit; padding: 3px 6px; min-width: 96px; }
.cfg-row input[type="checkbox"] { accent-color: var(--lime); width: 15px; height: 15px; }
.btn { background: var(--bg); color: var(--text); border: 1px solid var(--line); border-radius: 2px; font: inherit; font-size: 11px; text-transform: uppercase; letter-spacing: .06em; padding: 4px 10px; }
.btn:hover { border-color: var(--lime); color: var(--lime); }
.btn.primary { background: var(--lime); color: var(--bg); border-color: var(--lime); font-weight: 700; }
.btn.danger:hover, .chip.danger:hover { border-color: var(--err); color: var(--err); }
.ho-actions { display: flex; gap: 8px; margin-top: 10px; padding-top: 8px; border-top: 1px dashed var(--line); }
.cfg-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 4px; }

.hbtn { display: inline-flex; align-items: center; gap: 6px; padding: 3px 8px; background: transparent; color: var(--dim); border: 1px solid var(--line); border-radius: 2px; font: inherit; }
.hbtn:hover { color: var(--lime); border-color: var(--lime); }
.hbtn.danger:hover { color: var(--red); border-color: var(--red); }
.hbtn.busy { color: var(--bg); background: var(--lime); border-color: var(--lime); }
.hbtn.busy .px { animation: blink .6s steps(1) infinite; }
.settings { position: relative; }
.settings summary { list-style: none; display: inline-flex; align-items: center; gap: 6px; padding: 3px 8px; border: 1px solid var(--line); border-radius: 2px; color: var(--dim); cursor: pointer; }
.settings summary::-webkit-details-marker { display: none; }
.settings summary:hover, .settings[open] summary { color: var(--lime); border-color: var(--lime); }
.settings .panel { position: absolute; right: 0; top: calc(100% + 6px); width: min(340px, 90vw); padding: 12px; background: var(--surface); border: 1px solid var(--line); border-radius: 2px; box-shadow: 4px 4px 0 var(--bg); }
.kv { display: flex; justify-content: space-between; gap: 12px; padding: 5px 0; border-top: 1px solid var(--line); }
.kv:first-child { border-top: 0; }
.kv code { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 60%; }

.empty { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 22px 12px; text-align: center; color: var(--dim); }
.empty p { margin: 0; }
.empty .px { color: var(--line); margin-bottom: 6px; }
footer { margin-top: 36px; padding-top: 12px; border-top: 1px dashed var(--line); color: var(--dim); display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; overflow-wrap: anywhere; }
`;

const SCRIPT = `
(function () {
  var q = document.getElementById("q"), list = document.getElementById("ho-list"), none = document.getElementById("nomatch");
  var chips = document.querySelectorAll(".chip"), filter = "all";
  function apply() {
    if (!list) return;
    var term = q ? q.value.trim().toLowerCase() : "", shown = 0;
    list.querySelectorAll(".ho").forEach(function (el) {
      var ok = (filter === "all" || el.dataset.status === filter) && (!term || el.dataset.text.indexOf(term) !== -1);
      el.hidden = !ok;
      if (ok) shown++;
    });
    if (none) none.style.display = shown ? "none" : "flex";
  }
  chips.forEach(function (c) {
    c.addEventListener("click", function () {
      filter = c.dataset.filter;
      chips.forEach(function (o) { o.setAttribute("aria-pressed", String(o === c)); });
      apply();
    });
  });
  if (q) q.addEventListener("input", apply);
  document.addEventListener("keydown", function (e) {
    if (e.key === "/" && q && document.activeElement !== q) { e.preventDefault(); q.focus(); }
    if (e.key === "Escape" && q && document.activeElement === q) { q.value = ""; apply(); q.blur(); }
  });
  // who is active depends on the clock, not on when the file was written
  var activeMs = Number(document.body.dataset.activeMs) || 600000;
  function freshness() {
    var now = Date.now(), count = 0;
    document.querySelectorAll(".who-list [data-seen]").forEach(function (el) {
      var on = !el.dataset.dead && now - Date.parse(el.dataset.seen) < activeMs;
      el.hidden = !on; if (on) count++;
    });
    var card = document.getElementById("active-card");
    if (card) { card.querySelector(".num").textContent = count; card.classList.toggle("active", count > 0); }
    document.querySelectorAll("tr[data-seen]").forEach(function (tr) {
      var on = !tr.dataset.dead && now - Date.parse(tr.dataset.seen) < activeMs;
      tr.querySelector(".sq").classList.toggle("on", on);
      var t = tr.querySelector(".st .tag");
      if (t) { t.className = "tag " + (on ? "active" : "idle"); t.textContent = on ? "active" : "idle"; }
      var s = tr.querySelector(".seen");
      if (s) { s.classList.toggle("on", on); s.classList.toggle("dim", !on); }
    });
  }
  // "updated Ns ago": when the data last changed, ticking every second
  var generated = Date.parse(document.body.dataset.generated), statusText = document.getElementById("status-text");
  function ago() {
    if (!statusText || !(Number(document.body.dataset.refresh) > 0)) return;
    var s = Math.max(0, Math.round((Date.now() - generated) / 1000));
    statusText.textContent = "live · updated " + (s < 5 ? "just now" : s < 60 ? s + "s ago" : s < 3600 ? Math.floor(s / 60) + "m ago" : Math.floor(s / 3600) + "h ago");
  }
  freshness(); ago();
  setInterval(function () { freshness(); ago(); }, 1000);

  // live mode: reload on a timer, keeping what the user had open, filtered and scrolled
  var KEY = "shift-ui:" + location.pathname, every = Number(document.body.dataset.refresh) || 0;
  function save() {
    try {
      var open = [];
      document.querySelectorAll(".ho[open]").forEach(function (el) { open.push(el.dataset.id); });
      var boxes = {};
      document.querySelectorAll("[data-scroll]").forEach(function (el) { boxes[el.dataset.scroll] = el.scrollTop; });
      sessionStorage.setItem(KEY, JSON.stringify({ open: open, filter: filter, q: q ? q.value : "", y: window.scrollY,
        settings: !!document.querySelector(".settings[open]"), boxes: boxes }));
    } catch (e) {}
  }
  try {
    var st = JSON.parse(sessionStorage.getItem(KEY) || "null");
    if (st) {
      (st.open || []).forEach(function (id) { var el = document.querySelector('.ho[data-id="' + id + '"]'); if (el) el.open = true; });
      if (q && st.q) q.value = st.q;
      if (st.filter) chips.forEach(function (c) { if (c.dataset.filter === st.filter) c.click(); });
      if (st.settings) { var s = document.querySelector(".settings"); if (s) s.open = true; }
      apply();
      window.scrollTo(0, st.y || 0);
      if (st.boxes) document.querySelectorAll("[data-scroll]").forEach(function (el) {
        if (st.boxes[el.dataset.scroll]) el.scrollTop = st.boxes[el.dataset.scroll];
      });
    }
  } catch (e) {}
  window.addEventListener("beforeunload", save);
  // manual reload: same state-keeping path as the timer, with visible feedback
  var reloadBtn = document.getElementById("reload");
  function reloadNow() {
    if (reloadBtn) { reloadBtn.classList.add("busy"); var t = reloadBtn.querySelector("span"); if (t) t.textContent = "reloading"; }
    save();
    location.reload();
  }
  if (reloadBtn) reloadBtn.addEventListener("click", reloadNow);
  document.addEventListener("keydown", function (e) {
    if (e.key === "r" && !e.metaKey && !e.ctrlKey && !e.altKey && document.activeElement !== q) reloadNow();
  });
  var reloadTimer = null;
  if (every > 0) {
    reloadTimer = setInterval(function () {
      // never yank the page while someone is typing or editing settings
      if (document.hidden) return;
      if (document.activeElement && document.activeElement.closest("input, select, textarea")) return;
      save();
      location.reload();
    }, every * 1000);
  }
  document.querySelectorAll(".tool").forEach(function (b) {
    b.addEventListener("click", function () {
      var done = function () { b.classList.add("copied"); setTimeout(function () { b.classList.remove("copied"); }, 1400); };
      if (navigator.clipboard) navigator.clipboard.writeText(b.dataset.copy).then(done, done); else done();
    });
  });

  var cfgForm = document.getElementById("cfg-form");
  if (cfgForm) {
    cfgForm.addEventListener("submit", function (e) {
      e.preventDefault();
      var msg = document.getElementById("cfg-msg");
      var fd = new FormData(cfgForm);
      var payload = {
        auto_handover: fd.get("auto_handover"),
        lock_mode: fd.get("lock_mode"),
        auto_claim: cfgForm.querySelector('[name="auto_claim"]').checked,
        notify: cfgForm.querySelector('[name="notify"]').checked,
        handover_interval_minutes: Number(fd.get("handover_interval_minutes")),
        compact_threshold: Number(fd.get("compact_threshold")),
      };
      if (msg) msg.textContent = "saving...";
      fetch("/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          if (!res.ok) throw new Error(res.d && res.d.error ? res.d.error : "Save failed");
          if (msg) msg.textContent = "saved";
          save();
          location.reload();
        })
        .catch(function (err) {
          if (msg) msg.textContent = err.message;
        });
    });
  }

  document.querySelectorAll("[data-ho-action]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var action = btn.dataset.hoAction, id = btn.dataset.id;
      if (!action || !id) return;
      btn.disabled = true;
      var url = "/api/handovers/" + encodeURIComponent(id) + (action === "close" ? "/close" : "/delete");
      fetch(url, { method: "POST" })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          if (!res.ok) throw new Error(res.d && res.d.error ? res.d.error : "Action failed");
          save();
          location.reload();
        })
        .catch(function (err) {
          btn.disabled = false;
          alert(err.message);
        });
    });
  });

  var purgeBtn = document.getElementById("purge-superseded");
  if (purgeBtn) {
    purgeBtn.addEventListener("click", function () {
      purgeBtn.disabled = true;
      fetch("/api/handovers/purge-superseded", { method: "POST" })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          if (!res.ok) throw new Error(res.d && res.d.error ? res.d.error : "Purge failed");
          save();
          location.reload();
        })
        .catch(function (err) {
          purgeBtn.disabled = false;
          alert(err.message);
        });
    });
  }

  var stopBtn = document.getElementById("stop-server");
  if (stopBtn) {
    stopBtn.addEventListener("click", function () {
      stopBtn.disabled = true;
      fetch("/api/shutdown", { method: "POST" })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          if (!res.ok) throw new Error(res.d && res.d.error ? res.d.error : "Stop failed");
          if (reloadTimer) { clearInterval(reloadTimer); reloadTimer = null; }
          var st = document.querySelector(".status");
          var stText = document.getElementById("status-text");
          if (st) st.classList.remove("live");
          if (stText) stText.textContent = "server stopped";
        })
        .catch(function (err) {
          stopBtn.disabled = false;
          alert(err.message);
        });
    });
  }
})();
`;

/** Self-contained HTML snapshot of the project state, in the Shift pixel UI. */
export function renderDashboard(store: Store, opts: { refreshSeconds?: number; interactive?: boolean } = {}): string {
  const handovers = store.readAll<Handover>("handovers").reverse();
  const reviews = new Map(store.readAll<Review>("reviews", { archived: true }).map((r) => [r.id, r]));
  const tasks = listTasks(store);
  const locks = store.locks();
  const active = store.activeAgents();
  const presence = store.sessions();
  const stats = agentStats(store);
  const events = store.events(40).reverse();
  const summary = store.summary();
  const notes = store.listNotes({ limit: 20 }).reverse();
  const cfg = store.config();
  const project = store.root.split(/[\\/]/).pop() ?? store.root;
  const open = handovers.filter((h) => h.status === "open" || h.status === "acked").length;
  const disputed = handovers.filter((h) => h.status === "disputed").length;
  const doing = tasks.filter((t) => t.status === "doing").length;
  const live = !!opts.refreshSeconds;
  const statuses: TaskStatus[] = ["todo", "doing", "blocked", "done"];

  const stat = (label: string, value: number, ico: IconName, tone: "active" | "error", detail = "") =>
    `<div class="stat ${value > 0 ? tone : ""}">${icon(ico, 16)}<div><div class="num">${value}</div><div class="dim">${label}</div>${detail}</div></div>`;
  // presence is per session ("claude#1471"); label sessions "claude #1471" when there are several
  const labels = actorLabels([...Object.keys(presence), ...locks.map((l) => l.agent)]);
  const label = (a: string) => labels.get(a) ?? agentOf(a);
  const seenAgents = Object.entries(presence).sort((a, b) => b[1].last_seen.localeCompare(a[1].last_seen));
  const isDead = (a: string) => Boolean(presence[a] && !Store.isSessionLive(presence[a]));
  const activeNames = `<div class="who-list">${seenAgents
    .map(([agent, p]) => {
      const on = active.some((a) => a.agent === agent);
      const dead = isDead(agent);
      return `<span data-seen="${esc(p.last_seen)}"${dead ? ' data-dead="1"' : ""}${on ? "" : " hidden"}><span class="sq on"></span>${esc(label(agent))}</span>`;
    })
    .join("")}</div>`;

  const interactive = !!opts.interactive;
  const supersededCount = handovers.filter((h) => h.status === "superseded").length;
  const opt = (val: string, cur: string) => `<option value="${val}"${val === cur ? " selected" : ""}>${val}</option>`;
  const settings = interactive
    ? `<form id="cfg-form" class="cfg-form">
        <div class="cfg-row"><label for="cfg-auto-ho">auto_handover</label><select id="cfg-auto-ho" name="auto_handover">${["ask", "draft", "off"].map((v) => opt(v, cfg.auto_handover)).join("")}</select></div>
        <div class="cfg-row"><label for="cfg-lock-mode">lock_mode</label><select id="cfg-lock-mode" name="lock_mode">${["deny", "ask", "off"].map((v) => opt(v, cfg.lock_mode)).join("")}</select></div>
        <div class="cfg-row"><label for="cfg-auto-claim">auto_claim</label><input id="cfg-auto-claim" type="checkbox" name="auto_claim"${cfg.auto_claim ? " checked" : ""}></div>
        <div class="cfg-row"><label for="cfg-notify">notify</label><input id="cfg-notify" type="checkbox" name="notify"${cfg.notify ? " checked" : ""}></div>
        <div class="cfg-row"><label for="cfg-interval">handover_interval_minutes</label><input id="cfg-interval" type="number" min="0" name="handover_interval_minutes" value="${cfg.handover_interval_minutes}"></div>
        <div class="cfg-row"><label for="cfg-compact">compact_threshold</label><input id="cfg-compact" type="number" min="1" name="compact_threshold" value="${cfg.compact_threshold}"></div>
        <div class="cfg-foot"><span id="cfg-msg" class="dim"></span><button type="submit" class="btn primary">Save</button></div>
      </form>`
    : (
        [
          ["lock_mode", cfg.lock_mode],
          ["auto_claim", String(cfg.auto_claim)],
          ["verify_allow", cfg.verify_allow.length ? cfg.verify_allow.join(", ") : "none"],
          ["notify", String(cfg.notify)],
          ["auto_handover", cfg.auto_handover],
          ["worktree_dir", cfg.worktree_dir],
        ] as const
      )
        .map(([k, v]) => `<div class="kv"><span class="dim">${k}</span><code>${esc(v)}</code></div>`)
        .join("") + `<p class="dim">Run <code>shiftctl ui --open</code> for interactive controls, or edit <code>.shift/config.yml</code>.</p>`;

  const filters = ["all", "open", "acked", "closed", "disputed", "partial", "verified", "superseded"]
    .map((f) => `<button type="button" class="chip" data-filter="${f}" aria-pressed="${f === "all"}">${f}</button>`)
    .join("");

  // one row per session with a heartbeat (handover stats are per agent name), plus agents that only
  // have handovers; active first
  const statsOf = new Map(stats.map((s) => [s.agent, s]));
  const sessionAgents = new Set(Object.keys(presence).map(agentOf));
  const rows = [
    ...Object.keys(presence).map((actor) => ({ actor, ...(statsOf.get(agentOf(actor)) ?? { handovers: 0, disputed: 0, dispute_rate: undefined }) })),
    ...stats.filter((s) => !sessionAgents.has(s.agent)).map((s) => ({ ...s, actor: s.agent })),
  ].sort((a, b) => {
    const on = (x: string) => (active.some((y) => y.agent === x) ? 0 : 1);
    return on(a.actor) - on(b.actor) || (presence[b.actor]?.last_seen ?? "").localeCompare(presence[a.actor]?.last_seen ?? "");
  });
  const agentsTable = `<div class="tablebox scroll" data-scroll="agents"><table><tr><th>agent</th><th>status</th><th class="n">handovers</th><th class="n">disputed</th><th class="n">dispute rate</th><th>last seen</th></tr>${rows
    .map((s) => {
      const on = active.some((a) => a.agent === s.actor);
      const rate = s.dispute_rate === undefined ? "–" : Math.round(s.dispute_rate * 100) + "%";
      const seen = presence[s.actor]?.last_seen;
      const dead = seen ? isDead(s.actor) : false;
      return `<tr${seen ? ` data-seen="${esc(seen)}"${dead ? ' data-dead="1"' : ""}` : ""}><td><span class="sq ${on ? "on" : ""}"></span>${esc(label(s.actor))}</td><td class="st">${
        on ? tag("active", "active") : tag("idle", "idle")
      }</td><td class="n">${s.handovers}</td><td class="n">${s.disputed}</td><td class="n">${rate}</td><td class="seen ${on ? "on" : "dim"}">${time(seen)}</td></tr>`;
    })
    .join("")}</table></div>`;

  const locksTable = `<div class="tablebox scroll" data-scroll="locks"><table><tr><th>path</th><th>agent</th><th>reason</th><th>until</th></tr>${locks
    .map(
      (l) =>
        `<tr><td><code>${esc(l.path)}</code></td><td>${esc(label(l.agent))}${l.auto ? ` <span class="dim">auto</span>` : ""}</td><td>${esc(
          l.reason,
        )}</td><td class="dim">${time(l.expires)}</td></tr>`,
    )
    .join("")}</table></div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>shift · ${esc(project)}</title>
<style>${CSS}</style>
</head>
<body data-refresh="${live ? opts.refreshSeconds : 0}" data-generated="${new Date().toISOString()}" data-active-ms="${cfg.presence_active_minutes * 60_000}">
<header>
<div class="bar">
  <span class="brand">${pixelSvg(MARK, { size: 18, className: "mark", title: "shift" })}${pixelSvg(wordmark(), { size: 14 })}</span>
  <span class="project" title="${esc(store.root)}">${esc(project)}</span>
  <span class="spacer"></span>
  <span class="status ${live ? "live" : ""}" role="status" title="${live ? `reloads every ${opts.refreshSeconds}s; shows when the data last changed` : ""}"><span class="dot"></span><span id="status-text">${
    live ? "live · updated just now" : `snapshot · ${time(new Date().toISOString())} UTC`
  }</span></span>
  <button type="button" class="hbtn" id="reload" title="Reload (r)" aria-label="Reload the dashboard">${icon("reload", 14)}<span>reload</span></button>
  ${live ? `<button type="button" class="hbtn danger" id="stop-server" title="Stop UI server" aria-label="Stop UI server">${icon("stop", 14)}<span>stop</span></button>` : ""}
  <details class="settings"><summary aria-label="Settings">${icon("gear", 14)}<span>settings</span></summary>
    <div class="panel">${settings}</div>
  </details>
</div>
</header>
<main class="wrap">

<div class="grid stats">
${stat("open handovers", open, "handover", "active")}
${stat("disputed", disputed, "alert", "error")}
${stat("tasks in progress", doing, "task", "active")}
${stat("locks", locks.length, "lock", "active")}
${stat("active agents", active.length, "agent", "active", activeNames).replace('class="stat', 'id="active-card" class="stat')}
</div>

${summary ? `<section>${sectionHead("summary", "Project summary", "summary")}<div class="summary">${esc(summary.text)}</div></section>` : ""}

<section aria-labelledby="handovers">
${sectionHead(
  "handovers",
  "Handovers",
  "handover",
  handovers.length,
  handovers.length
    ? `<div class="toolbar"><label class="field">${icon("search", 12)}<input id="q" type="search" placeholder="filter  ( / )" aria-label="Filter handovers"></label>${filters}${
        interactive && supersededCount > 0
          ? `<button type="button" class="chip danger" id="purge-superseded">purge superseded (${supersededCount})</button>`
          : ""
      }</div>`
    : "",
)}
${
  handovers.length
    ? `<div id="ho-list" class="scroll" data-scroll="handovers">${handovers.map((h) => handoverCard(h, reviews, interactive)).join("\n")}</div>${emptyState("No handover matches the filter.", undefined, ' id="nomatch"')}`
    : emptyState("No handovers yet.", "An agent writes one with <code>/shift:handover</code>.")
}
</section>

<section aria-labelledby="tasks">
${sectionHead("tasks", "Tasks", "task", tasks.length)}
${
  tasks.length
    ? `<div class="grid board">${statuses.map((s) => taskColumn(s, tasks.filter((t) => t.status === s), tasks)).join("")}</div>`
    : emptyState("The board is empty.", "Split work into tasks with <code>/shift:plan</code>.")
}
</section>

<div class="grid two">
<section aria-labelledby="agents">
${sectionHead("agents", "Agents", "agent", rows.length)}
${rows.length ? agentsTable : emptyState("No agent activity yet.")}
</section>

<section aria-labelledby="locks">
${sectionHead("locks", "Locks", "lock", locks.length)}
${locks.length ? locksTable : emptyState("No locks.", "Files are locked automatically while an agent edits them.")}
</section>

<section aria-labelledby="notes">
${sectionHead("notes", "Notes", "note", notes.length)}
${
  notes.length
    ? `<ul class="feed scroll" data-scroll="notes">${notes
        .map(
          (n) =>
            `<li>${tag(n.kind)} <b>${esc(n.author)}</b>${n.to ? ` → ${esc(n.to)}` : ""}: ${esc(n.text.split("\n")[0])} <span class="dim">${time(n.created)}</span></li>`,
        )
        .join("")}</ul>`
    : emptyState("No notes yet.")
}
</section>

<section aria-labelledby="activity">
${sectionHead("activity", "Activity", "activity", events.length)}
${
  events.length
    ? `<ul class="feed scroll" data-scroll="activity">${events
        .map((e) => `<li><span class="dim">${time(e.ts)}</span> <b>${esc(e.agent)}</b> <span class="dim">${esc(e.type)}</span> ${esc(e.summary)}</li>`)
        .join("")}</ul>`
    : emptyState("Nothing happened yet.")
}
</section>
</div>

<section aria-labelledby="commands">
${sectionHead("commands", "Commands", "terminal")}
<div class="grid tools">${COMMANDS.map(
  ([cmd, ico, desc]) =>
    `<button type="button" class="tool" data-copy="${esc(cmd)}">${icon(ico, 16)}<span><b>${esc(cmd)}</b><span class="dim hint">${esc(
      desc,
    )}</span><span class="done-msg">copied to clipboard</span></span></button>`,
).join("")}</div>
</section>

<footer><span>${pixelSvg(MARK, { size: 10 })} shift</span><span>${esc(store.root)}</span></footer>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

/** Seconds between reloads of the shared dashboard page. */
export const LIVE_REFRESH_SECONDS = 5;

export const dashboardPath = (store: Store) => path.join(store.dir, "dashboard.html");

/**
 * Write the dashboard (default .shift/dashboard.html) and return its path. There is one dashboard
 * per project, shared by every agent and worktree; it reloads itself every LIVE_REFRESH_SECONDS.
 */
export function writeDashboard(store: Store, opts: { out?: string; refreshSeconds?: number } = {}): string {
  const out = path.resolve(opts.out ?? dashboardPath(store));
  writeAtomic(out, renderDashboard(store, { refreshSeconds: opts.refreshSeconds ?? LIVE_REFRESH_SECONDS }));
  return out;
}

/** Re-render the shared dashboard after a change, but only once someone has opened it. Never throws. */
export function refreshDashboardIfOpen(store: Store): void {
  try {
    if (fs.existsSync(dashboardPath(store))) writeDashboard(store);
  } catch {
    // the dashboard is a view; a failed render must never fail the write that triggered it
  }
}

const OPEN_DEDUPE_MS = 60_000;

/**
 * Open the shared dashboard in the browser unless another agent opened it in the last minute
 * (two agents asked at once: one tab is enough). Returns whether a browser was launched.
 */
export function openDashboardOnce(store: Store, file: string, force = false, opener: (f: string) => void = openFile): boolean {
  const stamp = path.join(store.dir, "ui.json");
  try {
    const last = JSON.parse(fs.readFileSync(stamp, "utf8")).opened_at as string;
    if (!force && Date.now() - Date.parse(last) < OPEN_DEDUPE_MS) return false;
  } catch {
    // never opened yet
  }
  writeAtomic(stamp, JSON.stringify({ opened_at: new Date().toISOString() }));
  opener(file);
  return true;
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
