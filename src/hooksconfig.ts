import path from "node:path";

/**
 * Hooks block for agents other than Claude Code. Printed for the user to paste; shift never edits
 * another tool's config by itself.
 */
export function hooksConfig(host: "gemini" | "codex", bin: string): string {
  const exe = path.resolve(bin);
  const cmd = (hook: string) => `node "${exe}" hook ${hook} --agent ${host} --format ${host}`;
  if (host === "gemini") {
    const block = {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", name: "shift-session-start", command: cmd("session-start"), timeout: 10000 }] }],
        BeforeTool: [
          { matcher: "write_file|replace", hooks: [{ type: "command", name: "shift-locks", command: cmd("pre-tool-use"), timeout: 10000 }] },
        ],
        SessionEnd: [{ hooks: [{ type: "command", name: "shift-session-end", command: cmd("session-end"), timeout: 10000 }] }],
      },
    };
    return `// Merge into .gemini/settings.json (project) or ~/.gemini/settings.json (user):\n${JSON.stringify(block, null, 2)}`;
  }
  const block = {
    hooks: {
      SessionStart: [{ matcher: "startup|resume|clear|compact", hooks: [{ type: "command", command: cmd("session-start"), statusMessage: "shift: loading handovers" }] }],
      PreToolUse: [{ matcher: "^apply_patch$", hooks: [{ type: "command", command: cmd("pre-tool-use"), timeout: 10 }] }],
      SessionEnd: [{ hooks: [{ type: "command", command: cmd("session-end"), timeout: 3 }] }],
    },
  };
  return (
    `// Save as .codex/hooks.json (project) or ~/.codex/hooks.json (user), merging with existing hooks.\n` +
    `// Codex runs new hooks only after you review and trust them with /hooks.\n${JSON.stringify(block, null, 2)}`
  );
}
