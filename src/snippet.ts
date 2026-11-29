import fs from "node:fs";
import path from "node:path";

/** Instructions block for agents without a plugin system (AGENTS.md, GEMINI.md, .cursor/rules). */
export const SNIPPET = `<!-- shift:begin -->
## Multi-agent protocol (shift)

Several AI agents work in this project. Coordinate through the \`shift\` MCP tools:

1. **Start of session:** call \`shift_status\`. Read \`shift_inbox\` if it shows messages.
2. **Taking over work:** \`shift_handover_ack\` the pending handover. Run \`shift_verify\` for claims
   that have a command, verify the rest yourself (run the tests, read the diff), and record it all with
   \`shift_review\`. Do not trust claims unchecked.
3. **Parallel work:** \`shift_claim\` files/directories before editing them; never edit paths another
   agent has claimed (check with \`shift_check\`). Use \`shift_release\` between steps; \`shift_handover_create\` releases your locks at handover.
4. **Tasks:** find work with \`shift_task_list\` (scope \`ready\`) and \`shift_task_take\`; split big work
   with \`shift_task_add\`; keep status current with \`shift_task_update\` (done / blocked + note / todo).
5. **Decisions and hazards:** \`shift_note\` with kind \`decision\` or \`warning\`. Ask another agent with
   kind \`question\` and \`to\`.
6. **Handovers:** When \`auto_handover\` is \`off\` (manual mode), only call \`shift_handover_create\` when
   the user explicitly asks or you are handing work off to another agent; use \`shift_release\` to release locks
   between steps. Otherwise, write one consolidated handover at the end of a session (default \`to: "all"\`;
   list the task ids in \`tasks\`), one claim per finished item with evidence (test command + result, commit,
   file:line) and, when a plain shell command proves it, a \`cmd\`. Include what is not done, next steps and risks.
7. **Housekeeping:** when \`shift_status\` says old items can be folded, run \`shift_compact\`, write the
   updated summary and save it with \`shift_compact_commit\`.
<!-- shift:end -->
`;

/** Append the protocol block to `file` once. Returns what happened. */
export function appendSnippet(file: string): string {
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (existing.includes("<!-- shift:begin -->")) return `${file} already has the shift block.`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, (existing ? existing.trimEnd() + "\n\n" : "") + SNIPPET);
  return `Added the shift block to ${file}.`;
}

/**
 * Instruction files to add the block to: the given ones, else AGENTS.md (read by Codex, Cursor and
 * others) plus GEMINI.md when it already exists. Paths must stay inside the project.
 */
export function instructionFiles(root: string, files?: string[]): string[] {
  const chosen = files?.length ? files : ["AGENTS.md", ...(fs.existsSync(path.join(root, "GEMINI.md")) ? ["GEMINI.md"] : [])];
  return chosen.map((f) => {
    const abs = path.resolve(root, f);
    if (path.relative(root, abs).startsWith("..")) throw new Error(`shift: "${f}" is outside the project`);
    return abs;
  });
}
