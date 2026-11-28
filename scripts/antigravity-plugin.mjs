// Builds antigravity/: the Antigravity plugin (skills = slash commands, hooks, MCP server).
// Generated from the Claude Code plugin's commands and skills so both stay in sync. Run by build.mjs.
import { chmodSync, copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const out = path.join(root, "antigravity");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const claude = JSON.parse(readFileSync(path.join(root, ".claude-plugin/plugin.json"), "utf8"));

rmSync(out, { recursive: true, force: true });
mkdirSync(path.join(out, "scripts"), { recursive: true });
mkdirSync(path.join(out, "assets"), { recursive: true });

writeFileSync(
  path.join(out, "plugin.json"),
  JSON.stringify(
    {
      name: "shift",
      version: pkg.version,
      description: claude.description,
      logo: "assets/logo.svg",
      author: claude.author,
      homepage: claude.homepage,
      license: claude.license,
    },
    null,
    2,
  ) + "\n",
);
copyFileSync(path.join(root, "assets/logo.svg"), path.join(out, "assets/logo.svg"));
copyFileSync(path.join(root, "dist/shiftctl.mjs"), path.join(out, "scripts/shiftctl.mjs"));

// Hosts started from a GUI do not inherit the shell PATH, so find node ourselves.
writeFileSync(
  path.join(out, "scripts/shift"),
  `#!/bin/sh
# Runs shiftctl with whatever node is installed, even when the host app does not inherit the
# shell PATH (nvm, Homebrew, Volta, fnm).
DIR="$(cd "$(dirname "$0")" && pwd)"
NODE="$(command -v node 2>/dev/null)"
if [ -z "$NODE" ]; then
  NODE="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1)"
fi
for n in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node" "$HOME/.local/share/fnm/aliases/default/bin/node" /usr/bin/node; do
  [ -n "$NODE" ] && break
  [ -x "$n" ] && NODE="$n"
done
if [ -z "$NODE" ]; then
  echo "shift: node not found; install Node.js 18+" >&2
  exit 127
fi
exec "$NODE" "$DIR/shiftctl.mjs" "$@"
`,
);
chmodSync(path.join(out, "scripts/shift"), 0o755);

writeFileSync(
  path.join(out, "mcp_config.json"),
  JSON.stringify(
    // ${PLUGIN_ROOT} is expanded in args, not in command, so run the launcher through sh
    { mcpServers: { shift: { command: "sh", args: ["${PLUGIN_ROOT}/scripts/shift", "mcp"], env: { SHIFT_AGENT: "antigravity" } } } },
    null,
    2,
  ) + "\n",
);

// Hook commands run in the plugin folder (the loader's own advice), so relative paths work everywhere.
const hook = (name) => `./scripts/shift hook ${name} --agent antigravity --format antigravity`;
writeFileSync(
  path.join(out, "hooks.json"),
  JSON.stringify(
    {
      shift: {
        SessionStart: [{ type: "command", command: hook("session-start"), timeout: 10 }],
        // heartbeat each invocation, so an agent that only reads or runs commands stays "active"
        PreInvocation: [{ type: "command", command: hook("heartbeat"), timeout: 10 }],
        // turn end: records a draft handover when the project changed and nobody handed over
        Stop: [{ type: "command", command: hook("turn-end"), timeout: 15 }],
        PreToolUse: [
          {
            matcher: "write_to_file|replace_file_content|multi_replace_file_content",
            hooks: [{ type: "command", command: hook("pre-tool-use"), timeout: 10 }],
          },
        ],
      },
    },
    null,
    2,
  ) + "\n",
);

// Claude commands become skills. Antigravity namespaces plugin skills as <plugin>:<skill>, so the
// skill "status" is typed /shift:status, the same as the Claude Code command.
const frontmatter = (text) => {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  const meta = Object.fromEntries(
    (m?.[1] ?? "")
      .split("\n")
      .map((l) => /^(\w[\w-]*):\s*(.*)$/.exec(l))
      .filter(Boolean)
      .map((x) => [x[1], x[2].replace(/^"(.*)"$/, "$1")]),
  );
  return { meta, body: m ? text.slice(m[0].length) : text };
};
for (const file of readdirSync(path.join(root, "commands")).filter((f) => f.endsWith(".md"))) {
  const name = path.basename(file, ".md");
  const { meta, body } = frontmatter(readFileSync(path.join(root, "commands", file), "utf8"));
  const text = body
    .replaceAll("$ARGUMENTS", "(whatever the user typed after the command, if anything)")

  mkdirSync(path.join(out, "skills", name), { recursive: true });
  writeFileSync(
    path.join(out, "skills", name, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${JSON.stringify(meta.description ?? name)}\n---\n\n${text.trim()}\n`,
  );
}
cpSync(path.join(root, "skills"), path.join(out, "skills"), { recursive: true });
console.log("antigravity plugin written to antigravity/");
