import { readFileSync } from "node:fs";
import { build } from "esbuild";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const plugin = JSON.parse(readFileSync(new URL("./.claude-plugin/plugin.json", import.meta.url), "utf8"));
if (plugin.version !== version) {
  console.error(`version mismatch: package.json ${version}, .claude-plugin/plugin.json ${plugin.version}`);
  process.exit(1);
}

await build({
  entryPoints: ["src/cli.ts"],
  bundle: true,
  platform: "node",
  target: "node18",
  format: "esm",
  outfile: "dist/shiftctl.mjs",
  define: { __SHIFT_VERSION__: JSON.stringify(version) },
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);",
  },
  logLevel: "info",
});

// brand assets (assets/logo.svg, assets/banner.svg) from the UI's pixel bitmaps
const gen = await build({ entryPoints: ["scripts/assets.ts"], bundle: true, platform: "node", format: "esm", write: false, logLevel: "silent" });
const { writeFileSync, rmSync } = await import("node:fs");
const tmp = new URL("./.assets-gen.mjs", import.meta.url);
writeFileSync(tmp, gen.outputFiles[0].text);
process.argv[2] = "assets";
try {
  await import(tmp.href);
} finally {
  rmSync(tmp);
}

// the Antigravity plugin, from the same bundle, commands and skills
await import(new URL("./scripts/antigravity-plugin.mjs", import.meta.url).href);
