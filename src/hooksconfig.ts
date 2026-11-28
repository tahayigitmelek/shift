import path from "node:path";

/**
 * Hooks block for agents other than Claude Code. Printed for the user to paste; shift never edits
 * another tool's config by itself.
 */
export type HooksHost = "gemini" | "codex" | "antigravity";

export function hooksConfig(host: HooksHost, bin: string): string {
  const exe = path.resolve(bin);
  // absolute node: desktop hosts do not inherit the shell PATH (nvm, Homebrew)
  const cmd = (hook: string) => `"${process.execPath}" "${exe}" hook ${hook} --agent ${host} --format ${host}`;
  if (host === "antigravity") {
    // keyed by hook name; Antigravity has no SessionEnd, so auto locks end via TTL, presence or handover
    const block = {
      shift: {
        SessionStart: [{ type: "command", command: cmd("session-start"), timeout: 10 }],
        PreInvocation: [{ type: "command", command: cmd("heartbeat"), timeout: 10 }],
        Stop: [{ type: "command", command: cmd("turn-end"), timeout: 15 }],
        PreToolUse: [
          {
            matcher: "write_to_file|replace_file_content|multi_replace_file_content",
            hooks: [{ type: "command", command: cmd("pre-tool-use"), timeout: 10 }],
          },
        ],
      },
    };
    return JSON.stringify(block, null, 2);
  }
  if (host === "gemini") {
    const block = {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", name: "shift-session-start", command: cmd("session-start"), timeout: 10000 }] }],
        BeforeTool: [
          { matcher: "write_file|replace", hooks: [{ type: "command", name: "shift-locks", command: cmd("pre-tool-use"), timeout: 10000 }] },
        ],
        SessionEnd: [{ hooks: [{ type: "command", name: "shift-session-end", command: cmd("session-end"), timeout: 10000 }] }],
        BeforeAgent: [{ hooks: [{ type: "command", name: "shift-heartbeat", command: cmd("heartbeat"), timeout: 10000 }] }],
        AfterAgent: [{ hooks: [{ type: "command", name: "shift-turn-end", command: cmd("turn-end"), timeout: 15000 }] }],
      },
    };
    return JSON.stringify(block, null, 2);
  }
  const block = {
    hooks: {
      SessionStart: [{ matcher: "startup|resume|clear|compact|fork", hooks: [{ type: "command", command: cmd("session-start"), statusMessage: "shift: loading handovers" }] }],
      // Codex has no hook name field; statusMessage is the only label it shows
      PreToolUse: [{ matcher: "^apply_patch$", hooks: [{ type: "command", command: cmd("pre-tool-use"), timeout: 10, statusMessage: "shift: checking file locks" }] }],
      SessionEnd: [{ hooks: [{ type: "command", command: cmd("session-end"), timeout: 3, statusMessage: "shift: releasing auto locks" }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: cmd("heartbeat"), timeout: 10, statusMessage: "shift: heartbeat" }] }],
      Stop: [{ hooks: [{ type: "command", command: cmd("turn-end"), timeout: 15, statusMessage: "shift: checking for a handover" }] }],
    },
  };
  return JSON.stringify(block, null, 2);
}

/** Where to put the JSON that hooksConfig prints. Shown on stderr so stdout stays valid JSON. */
export function hooksConfigHint(host: HooksHost): string {
  if (host === "antigravity")
    return "merge the object below into ~/.gemini/config/hooks.json (or .agents/hooks.json in the project); check with /hooks in agy";
  return host === "gemini"
    ? "merge the hooks object below into .gemini/settings.json (project) or ~/.gemini/settings.json (user)"
    : "merge the hooks object below into .codex/hooks.json (trusted project) or ~/.codex/hooks.json, then trust it with /hooks";
}
