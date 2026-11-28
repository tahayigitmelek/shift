const KNOWN: Array<[RegExp, string]> = [
  [/claude/, "claude"],
  [/codex/, "codex"],
  [/antigravity|\bagy\b/, "antigravity"],
  [/gemini/, "gemini"],
  [/cursor/, "cursor"],
  [/copilot/, "copilot"],
  [/windsurf|codeium/, "windsurf"],
  [/cline/, "cline"],
  [/zed/, "zed"],
];

/** Turn an MCP client name ("claude-code", "codex-mcp-client") into a short agent id. */
export function normalizeAgent(name: string): string {
  const lower = name.trim().toLowerCase();
  for (const [re, id] of KNOWN) if (re.test(lower)) return id;
  const slug = lower
    .replace(/[-_ ]?(mcp[-_ ]?client|client|cli)$/g, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "unknown";
}

/** SHIFT_AGENT env wins (lets two instances of the same AI run side by side), then the given name. */
export function resolveAgent(name?: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.SHIFT_AGENT?.trim();
  if (fromEnv) return fromEnv;
  if (name && name.trim()) return normalizeAgent(name);
  return "unknown";
}
