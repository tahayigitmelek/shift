import YAML from "yaml";
import type { Handover, Note, Review } from "./types.js";

const FM = /^---\n([\s\S]*?)\n---\n?/;

export function toDoc(data: object, body: string): string {
  return `---\n${YAML.stringify(data, { lineWidth: 0 }).trimEnd()}\n---\n\n${body.trimEnd()}\n`;
}

export function fromDoc<T>(text: string): T {
  const m = FM.exec(text);
  if (!m) throw new Error("shift: file has no frontmatter");
  return YAML.parse(m[1]) as T;
}

const list = (items: string[]) => (items.length ? items.map((i) => `- ${i}`).join("\n") : "_none_");

export function renderHandover(h: Handover): string {
  const claims = h.done.length
    ? h.done
        .map((c, i) => `${i}. ${c.text}${c.evidence ? `\n   - evidence: ${c.evidence}` : ""}${c.cmd ? `\n   - check: \`${c.cmd}\`` : ""}`)
        .join("\n")
    : "_none_";
  const g = h.git;
  const gitLine = g
    ? `branch \`${g.branch ?? "?"}\`, head \`${g.head?.slice(0, 10) ?? "?"}\`` +
      (g.base ? `, range \`${g.base.slice(0, 10)}..${g.head?.slice(0, 10)}\`` : "") +
      (g.dirty ? ", uncommitted changes" : "") +
      (g.worktree ? `, worktree \`${g.worktree}\`` : "")
    : "no git";
  const ack =
    (h.acked_by ? `, acked by **${h.acked_by}** at ${h.acked_at}` : "") +
    (h.auto ? ", auto-recorded by shift" : "") +
    (h.superseded_by ? `, superseded by ${h.superseded_by}` : "");
  return [
    `# Handover ${h.id}`,
    `**${h.from}** → **${h.to}** · ${h.created} · status **${h.status}**${ack}`,
    `Git: ${gitLine}`,
    `## Goal\n${h.goal}`,
    `## Done (claims)\n${claims}`,
    `## Not done / blocked\n${list(h.not_done)}`,
    `## Next steps\n${list(h.next_steps)}`,
    `## Risks / gotchas\n${list(h.risks)}`,
    `## Verification run\n${list(h.verification)}`,
    `## Files touched\n${list(h.files.map((f) => `\`${f}\``))}`,
    g?.deleted?.length ? `## Deleted\n${list(g.deleted.map((f) => `\`${f}\``))}` : "",
    g?.commits?.length ? `## Commits\n${list(g.commits.map((c) => `\`${c}\``))}` : "",
    h.tasks?.length ? `## Tasks\n${list(h.tasks)}` : "",
    h.reviews.length ? `## Reviews\n${list(h.reviews)}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function renderReview(r: Review, h?: Handover): string {
  const rows = r.verdicts
    .map((v) => {
      const claim = h?.done[v.claim]?.text ?? `claim ${v.claim}`;
      return `- [${v.verdict}] ${v.claim}. ${claim}${v.note ? `\n  - ${v.note}` : ""}`;
    })
    .join("\n");
  return [
    `# Review ${r.id}`,
    `**${r.reviewer}** on ${r.handover} · ${r.created} · result **${r.result}**`,
    `## Summary\n${r.summary}`,
    `## Verdicts\n${rows || "_none_"}`,
  ].join("\n\n");
}

export function renderNote(n: Note): string {
  const head = `**${n.author}**${n.to ? ` → **${n.to}**` : ""} · ${n.kind} · ${n.created}`;
  const files = n.files.length ? `\n\nFiles: ${n.files.map((f) => `\`${f}\``).join(", ")}` : "";
  const ref = n.ref ? `\n\nRe: ${n.ref}` : "";
  return `${head}\n\n${n.text}${files}${ref}`;
}

/** One-line summary used in lists and context injection. */
export function handoverLine(h: Handover): string {
  return `${h.id} [${h.status}] ${h.from} → ${h.to}: ${h.goal.split("\n")[0].slice(0, 120)}`;
}

export function noteLine(n: Note): string {
  return `${n.id} [${n.kind}] ${n.author}${n.to ? ` → ${n.to}` : ""}: ${n.text.split("\n")[0].slice(0, 160)}`;
}
