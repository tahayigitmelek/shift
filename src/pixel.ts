/**
 * Pixel-art primitives for the Shift UI: bitmaps rendered as crisp SVG rects.
 * Each bitmap row is a string; "#" is a lit pixel, anything else is empty.
 */

export type Bitmap = readonly string[];

export function pixelSvg(bitmap: Bitmap, opts: { size?: number; title?: string; className?: string } = {}): string {
  const w = Math.max(...bitmap.map((r) => r.length));
  const h = bitmap.length;
  const rects: string[] = [];
  bitmap.forEach((row, y) => {
    // merge horizontal runs into one rect: fewer nodes, no hairline seams
    let x = 0;
    while (x < row.length) {
      if (row[x] !== "#") {
        x++;
        continue;
      }
      let end = x;
      while (row[end] === "#") end++;
      rects.push(`<rect x="${x}" y="${y}" width="${end - x}" height="1"/>`);
      x = end;
    }
  });
  const size = opts.size ?? 16;
  const label = opts.title ? `role="img" aria-label="${opts.title}"` : `aria-hidden="true"`;
  return `<svg class="px ${opts.className ?? ""}" viewBox="0 0 ${w} ${h}" width="${(size * w) / h}" height="${size}" shape-rendering="crispEdges" fill="currentColor" ${label}>${rects.join("")}</svg>`;
}

/** 5x7 glyphs for the wordmark. */
const GLYPHS: Record<string, Bitmap> = {
  S: [".####", "#....", "#....", ".###.", "....#", "....#", "####."],
  H: ["#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  I: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "#####"],
  F: ["#####", "#....", "#....", "####.", "#....", "#....", "#...."],
  T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
};

/** "SHIFT" as one bitmap, glyphs separated by one empty column. */
export function wordmark(text = "SHIFT"): Bitmap {
  const glyphs = [...text].map((c) => GLYPHS[c] ?? GLYPHS.I);
  return Array.from({ length: 7 }, (_, y) => glyphs.map((g) => g[y]).join("."));
}

/** Logo mark: two offset blocks handing over, 8x8. */
export const MARK: Bitmap = ["####....", "####....", "####....", "########", "########", "....####", "....####", "....####"];

export const ICONS = {
  handover: ["..#.....", ".##.....", "########", ".##.....", "..#..#..", ".....##.", "########", ".....##."],
  alert: ["...##...", "...##...", "..####..", "..#..#..", ".##..##.", ".#....#.", "##.##.##", "########"],
  task: ["########", "#......#", "#.....##", "#....#.#", "##..#..#", "#.##...#", "#..#...#", "########"],
  lock: ["..####..", ".#....#.", ".#....#.", "########", "#......#", "#..##..#", "#..##..#", "########"],
  agent: ["...##...", "########", "#......#", "#.#..#.#", "#......#", "#.####.#", "#......#", "########"],
  note: ["######..", "#....##.", "#.##..##", "#......#", "#.####.#", "#......#", "#.###..#", "########"],
  activity: ["........", "....#...", "...#.#..", "#.#...#.", ".#.....#", "........", "........", "........"],
  summary: ["########", "#......#", "#.####.#", "#......#", "#.####.#", "#......#", "#.##...#", "########"],
  gear: ["...##...", ".#.##.#.", "..####..", "###..###", "###..###", "..####..", ".#.##.#.", "...##..."],
  empty: ["##.##.##", "#......#", "........", "#......#", "#......#", "........", "#......#", "##.##.##"],
  terminal: ["########", "#......#", "#.#....#", "#..#...#", "#.#....#", "#...##.#", "#......#", "########"],
  search: [".####...", "#....#..", "#....#..", "#....#..", ".####...", ".....#..", "......#.", ".......#"],
  reload: ["..#####.", ".#....##", "#....###", "#.......", "#.......", "#......#", ".#....#.", "..####.."],
  stop: ["........", ".######.", ".######.", ".######.", ".######.", ".######.", ".######.", "........"],
  copy: ["#####...", "#...#...", "#.######", "#.#....#", "###....#", "..#....#", "..#....#", "..######"],
} satisfies Record<string, Bitmap>;

export type IconName = keyof typeof ICONS;

export const icon = (name: IconName, size = 16, title?: string) => pixelSvg(ICONS[name], { size, title });
