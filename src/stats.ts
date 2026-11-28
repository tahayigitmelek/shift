import type { Store } from "./store.js";
import type { Handover, Review } from "./types.js";

export interface AgentStats {
  agent: string;
  handovers: number;
  reviewed: number;
  claims: number;
  confirmed: number;
  disputed: number;
  unverified: number;
  /** disputed / (confirmed + disputed); undefined until at least one claim was checked */
  dispute_rate?: number;
  reviews_given: number;
  disputes_raised: number;
}

/**
 * Per-agent track record, including archived history. A handover counts by its latest review.
 * dispute_rate only looks at claims someone actually checked, so unverified claims do not dilute it.
 */
export function agentStats(store: Store): AgentStats[] {
  const handovers = store.readAll<Handover>("handovers", { archived: true });
  const reviews = new Map(store.readAll<Review>("reviews", { archived: true }).map((r) => [r.id, r]));
  const by = new Map<string, AgentStats>();
  const get = (agent: string) => {
    let s = by.get(agent);
    if (!s) {
      s = { agent, handovers: 0, reviewed: 0, claims: 0, confirmed: 0, disputed: 0, unverified: 0, reviews_given: 0, disputes_raised: 0 };
      by.set(agent, s);
    }
    return s;
  };
  for (const h of handovers) {
    const s = get(h.from);
    s.handovers++;
    const latest = h.reviews.map((id) => reviews.get(id)).filter((r): r is Review => !!r).at(-1);
    if (!latest) continue;
    s.reviewed++;
    s.claims += latest.verdicts.length;
    for (const v of latest.verdicts) s[v.verdict]++;
  }
  for (const r of reviews.values()) {
    const s = get(r.reviewer);
    s.reviews_given++;
    s.disputes_raised += r.verdicts.filter((v) => v.verdict === "disputed").length;
  }
  for (const s of by.values()) {
    const checked = s.confirmed + s.disputed;
    if (checked) s.dispute_rate = s.disputed / checked;
  }
  return [...by.values()].sort((a, b) => b.handovers - a.handovers || a.agent.localeCompare(b.agent));
}

const pct = (x?: number) => (x === undefined ? "–" : `${Math.round(x * 100)}%`);

export function renderStats(stats: AgentStats[]): string {
  if (!stats.length) return "No handovers yet.";
  const rows = stats.map(
    (s) =>
      `| ${s.agent} | ${s.handovers} | ${s.reviewed} | ${s.claims} | ${s.confirmed} | ${s.disputed} | ${s.unverified} | ${pct(s.dispute_rate)} | ${s.reviews_given} | ${s.disputes_raised} |`,
  );
  return [
    "| agent | handovers | reviewed | claims | confirmed | disputed | unverified | dispute rate | reviews given | disputes raised |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...rows,
    "",
    "dispute rate = disputed / (confirmed + disputed) over each handover's latest review. A high rate means that agent's claims need a closer look.",
  ].join("\n");
}
