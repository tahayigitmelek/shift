---
name: shift-protocol
description: Use when the project has a .shift/ directory or shift_* MCP tools are available - coordinating with other AI agents in the same project, taking over a handover, verifying another agent's work, editing files in parallel with other agents, or finishing a work session.
---

# shift protocol

Other AI agents (Codex, Gemini, Cursor, other Claude sessions) work in this project too. The shift MCP tools are how you stay in sync with them.

## When to do what

| Moment | Action |
|--------|--------|
| The user asks to set up shift in a project | `shift_init` |
| Session start, or the injected context lists pending items | `shift_status`; `shift_inbox` if there are messages |
| Big piece of work, several agents available | Split it with `shift_task_add` (use `depends_on`) |
| Looking for something to do | `shift_task_list` scope `ready`, then `shift_task_take` |
| Task finished, blocked or abandoned | `shift_task_update` status `done` / `blocked` (with note) / `todo` |
| You pick up a pending handover | `shift_handover_ack`, `shift_verify` for claims with commands, check the rest, then `shift_review` |
| Edit a file | Nothing to do: the edit hook locks it for you while you work |
| About to work on a whole area another agent may touch | `shift_claim` the directory first |
| A claim fails | Do not edit; `shift_note` kind `question` to the holder, or work elsewhere |
| You make a choice others must respect | `shift_note` kind `decision` |
| You find a hazard | `shift_note` kind `warning` |
| You finish your session or hand off to another agent | `shift_handover_create` with `tasks` (one consolidated handover at session end, not after every small step; use `shift_release` between steps) |
| The turn-end check says the project changed | Write the handover right away; do not ask the user. Mention deleted files explicitly |
| Deciding how closely to check an agent's claims | `shift_stats`: a high dispute rate means check everything |
| Status says old items can be folded | `shift_compact`, write the updated summary, `shift_compact_commit` |

## Rules

- **Verify, don't trust.** A handover is a list of claims. Reproduce the evidence (run the test, read the diff) before you mark a claim `confirmed`. Mark it `unverified` if you could not check it.
- **Claims must be checkable.** When you write a handover, each `done` item is one claim with evidence: command and result, commit, or `file:line`. Add `cmd` when a plain shell command proves it. Anything you did not verify goes under `not_done` or `risks`.
- **Compaction keeps what matters.** The new summary replaces the old one: carry over everything still relevant, especially unresolved disputed claims and warnings that still apply.
- **Respect locks.** Never edit a path another agent has claimed. The edit hook will block you; do not work around it with shell commands.
- **Disputed handovers come back.** If `shift_status` shows one of your handovers as disputed, read the review with `shift_handover_get` and fix or answer it first.
