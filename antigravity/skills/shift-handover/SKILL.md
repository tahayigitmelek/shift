---
name: shift-handover
description: "Hand your current work over to another agent with checkable claims"
---

Write a shift handover for the work done in this session. Target and context: (whatever the user typed after the command, if anything) (target defaults to `any`).

1. Review what you actually did: run `git status` and `git diff`, and re-run the relevant tests or build so the claims rest on fresh evidence.
2. Call `shift_handover_create` (it releases your locks; pass `keep_locks: true` only if you will keep working on those paths) with:
   - `goal`: the overall task in one or two sentences.
   - `done`: one claim per finished item. Each claim must be checkable by someone else; put the proof in `evidence` (test command and result, commit hash, `file:line`). When a shell command proves the claim, also set `cmd` (run from the project root, exit 0 = true, e.g. `npm test -- login.spec.ts`), so the receiver can check it with `shift_verify`. Prefer plain commands without `;`, `&&`, pipes or `$()`: only those can run automatically.
   - `not_done`: what is unfinished or blocked, and why.
   - `next_steps`: concrete actions, in order.
   - `risks`: fragile spots, assumptions, things you were unsure about.
   - `verification`: the commands you ran and their outcomes.
   - `tasks`: the board tasks (tk-...) this work belongs to, if any.
3. Update those tasks with `shift_task_update`: `done` if finished and verified, `todo` to put an unfinished one back on the board, `blocked` with a note saying why.
4. Record any decision another agent must respect with `shift_note` kind `decision`.
5. Reply with the handover id and a two-line summary.

Do not claim anything you did not verify. Put unverified work under `not_done` or `risks`.
