/**
 * Terminal styling for shiftctl, following the Shift design system: lime only for active /
 * primary, red only for errors, dim for secondary text. Plain text when NO_COLOR is set or
 * stdout is not a TTY (pipes, hooks, MCP never get escape codes).
 */
import { MARK, wordmark } from "./pixel.js";

const enabled = (): boolean =>
  !process.env.NO_COLOR && (process.env.FORCE_COLOR ? process.env.FORCE_COLOR !== "0" : !!process.stdout.isTTY);

const rgb = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  return `${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}`;
};
const paint = (hex: string, bold = false) => (s: string) => (enabled() ? `\x1b[${bold ? "1;" : ""}38;2;${rgb(hex)}m${s}\x1b[0m` : s);

export const c = {
  lime: paint("#D6FF72"),
  limeBold: paint("#D6FF72", true),
  text: paint("#F4F4F5"),
  bold: paint("#F4F4F5", true),
  dim: paint("#9699A3"),
  line: paint("#34363D"),
  err: paint("#FF6B6B"),
};

/** Two bitmap rows per text line using half blocks, so the wordmark stays compact. */
function halfBlocks(rows: readonly string[]): string[] {
  const out: string[] = [];
  for (let y = 0; y < rows.length; y += 2) {
    const top = rows[y], bottom = rows[y + 1] ?? "";
    const w = Math.max(top.length, bottom.length);
    let line = "";
    for (let x = 0; x < w; x++) {
      const t = top[x] === "#", b = bottom[x] === "#";
      line += t && b ? "█" : t ? "▀" : b ? "▄" : " ";
    }
    out.push(line);
  }
  return out;
}

/** Pixel logo: lime mark + wordmark, 4 lines tall. */
export function banner(subtitle?: string): string {
  const mark = halfBlocks(MARK);
  const wm = halfBlocks(["", ...wordmark()]); // pad so the 7-row wordmark centers on the 8-row mark
  const lines = mark.map((m, i) => `${c.lime(m)}  ${c.bold(wm[i] ?? "")}`);
  if (subtitle) lines[lines.length - 1] += `   ${c.dim(subtitle)}`;
  return lines.join("\n");
}

export const rule = (width = 48) => c.line("─".repeat(width));

const STATUS_TONE: Record<string, (s: string) => string> = {
  open: c.lime, acked: c.lime, doing: c.lime, question: c.lime,
  verified: c.bold, done: c.bold, confirmed: c.bold, decision: c.bold,
  disputed: c.err, blocked: c.err, warning: c.err,
  partial: c.dim, unverified: c.dim, todo: c.dim, dropped: c.dim,
};

/** Color [status] tags inside a line. */
export const tagStatuses = (line: string) =>
  line.replace(/\[([a-z]+)\]/g, (m, s: string) => (STATUS_TONE[s] ? STATUS_TONE[s](`[${s}]`) : m));

/**
 * Style the plain status overview (the same text agents get from shift_status) for a terminal:
 * section titles become lime ■ headings, items get pixel bullets, statuses are colored.
 */
export function styleStatus(text: string): string {
  return text
    .split("\n")
    .map((line, i) => {
      if (i === 0) return c.dim(line);
      if (/^\S.*:$/.test(line)) return `${c.lime("■")} ${c.bold(line.slice(0, -1).toUpperCase())}`;
      if (line.startsWith("  - ")) return `  ${c.line("▪")} ${tagStatuses(line.slice(4))}`;
      if (line === "Nothing pending.") return c.dim("□ nothing pending");
      return line;
    })
    .join("\n");
}

/** Usage text: commands bright, descriptions dim. */
export function styleUsage(usage: string): string {
  return usage
    .split("\n")
    .map((line) => {
      const m = /^(\s+)(shiftctl .*?)(\s{2,})(.*)$/.exec(line);
      if (m) return `${m[1]}${c.text(m[2])}${m[3]}${c.dim(m[4])}`;
      if (/^\s+shiftctl /.test(line)) return c.text(line);
      if (/^\s{10,}\S/.test(line)) return c.dim(line);
      if (/^[A-Z][a-z]+:/.test(line)) return c.lime(line);
      return line;
    })
    .join("\n");
}

export const ok = (s: string) => `${c.lime("■")} ${s}`;
export const fail = (s: string) => `${c.err("■")} ${s}`;
export const info = (s: string) => `${c.line("■")} ${c.dim(s)}`;
