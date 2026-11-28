/** Instructions block for agents without a plugin system (AGENTS.md, GEMINI.md, .cursor/rules). */
export const SNIPPET = `<!-- shift:begin -->
## Multi-agent protocol (shift)

Several AI agents work in this project. Coordinate through the \`shift\` MCP tools:

1. **Start of session:** call \`shift_status\`. Read \`shift_inbox\` if it shows messages.
2. **Taking over work:** \`shift_handover_ack\` the pending handover. Run \`shift_verify\` for claims
   that have a command, verify the rest yourself (run the tests, read the diff), and record it all with
   \`shift_review\`. Do not trust claims unchecked.
3. **Parallel work:** \`shift_claim\` files/directories before editing them; never edit paths another
   agent has claimed (check with \`shift_check\`). \`shift_handover_create\` releases your locks.
4. **Tasks:** find work with \`shift_task_list\` (scope \`ready\`) and \`shift_task_take\`; split big work
   with \`shift_task_add\`; keep status current with \`shift_task_update\` (done / blocked + note / todo).
5. **Decisions and hazards:** \`shift_note\` with kind \`decision\` or \`warning\`. Ask another agent with
   kind \`question\` and \`to\`.
6. **Before you stop:** \`shift_handover_create\` (list the task ids in \`tasks\`). One claim per finished item, each with evidence
   (test command + result, commit, file:line) and, when a plain shell command proves it, a \`cmd\`.
   Include what is not done, next steps and risks.
7. **Housekeeping:** when \`shift_status\` says old items can be folded, run \`shift_compact\`, write the
   updated summary and save it with \`shift_compact_commit\`.
<!-- shift:end -->
`;
