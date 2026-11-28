// Generates the brand assets in assets/ from the same pixel bitmaps the UI uses.
// Run through `npm run build` (build.mjs bundles and executes this file).
import fs from "node:fs";
import path from "node:path";
import { MARK, wordmark, type Bitmap } from "../src/pixel.js";

const C = { bg: "#111318", surface: "#20232A", line: "#34363D", text: "#F4F4F5", dim: "#9699A3", lime: "#D6FF72" };

function rects(b: Bitmap, ox: number, oy: number, px: number, fill: string): string {
  const out: string[] = [];
  b.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (row[x] !== "#") { x++; continue; }
      let e = x;
      while (row[e] === "#") e++;
      out.push(`<rect x="${ox + x * px}" y="${oy + y * px}" width="${(e - x) * px}" height="${px}" fill="${fill}"/>`);
      x = e;
    }
  });
  return out.join("");
}

const width = (b: Bitmap) => Math.max(...b.map((r) => r.length));

function logo(px: number): string {
  const wm = wordmark();
  const markW = width(MARK) * px, gap = 3 * px, wmPx = Math.round((px * 8) / 7);
  const w = markW + gap + width(wm) * wmPx, h = 8 * px;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" shape-rendering="crispEdges" role="img" aria-label="shift">${rects(MARK, 0, 0, px, C.lime)}${rects(wm, markW + gap, (h - 7 * wmPx) / 2, wmPx, C.text)}</svg>\n`;
}

function banner(): string {
  const W = 1280, H = 320, px = 12, wm = wordmark(), wmPx = 14;
  const lw = width(MARK) * px + 4 * px + width(wm) * wmPx;
  const ox = (W - lw) / 2, oy = (H - 8 * px) / 2 - 14;
  // a faint pixel grid of single dots, the only decoration
  const dots: string[] = [];
  for (let y = 24; y < H - 16; y += 24) for (let x = 24; x < W - 16; x += 24) dots.push(`<rect x="${x}" y="${y}" width="2" height="2"/>`);
  const strip = Array.from({ length: 12 }, (_, i) => `<rect x="${W / 2 - 6 * 14 + i * 14}" y="${oy + 8 * px + 40}" width="8" height="4" fill="${i < 4 ? C.lime : C.line}"/>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" shape-rendering="crispEdges" role="img" aria-label="shift: shift changes for AI coding agents">
<rect width="${W}" height="${H}" fill="${C.bg}"/>
<g fill="${C.surface}">${dots.join("")}</g>
<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" fill="none" stroke="${C.line}"/>
${rects(MARK, ox, oy, px, C.lime)}${rects(wm, ox + width(MARK) * px + 4 * px, oy + (8 * px - 7 * wmPx) / 2, wmPx, C.text)}
${strip}
</svg>
`;
}

const dir = process.argv[2] ?? "assets";
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, "logo.svg"), logo(8));
fs.writeFileSync(path.join(dir, "banner.svg"), banner());
console.log(`assets written to ${dir}/`);
