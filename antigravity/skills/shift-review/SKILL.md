---
name: shift-review
description: "Take over a pending handover and verify its claims"
---

Take over and verify a shift handover. Handover id: (whatever the user typed after the command, if anything) (if empty, use `shift_handover_list` and pick the oldest pending one; ask me if there are several addressed to different agents).

1. `shift_handover_get` to read it in full. Note the git range and files touched.
2. `shift_handover_ack` to take ownership.
3. If claims have a `check:` command, call `shift_verify` (record=false). It runs the allowed ones and lists the rest; run those yourself with your shell tool.
4. Verify every remaining claim yourself. Read the diff for the range, run the tests or commands given as evidence, check the cited `file:line`. Do not accept a claim because it is written down.
5. Call `shift_review` with one verdict per claim, combining the `shift_verify` results with your own checks:
   - `confirmed`: you reproduced the evidence.
   - `disputed`: you found it false or broken; say what you observed in `note`.
   - `unverified`: you could not check it; say why.
6. If anything is disputed or unclear, ask the author with `shift_note` kind `question`, `to` = the author, `ref` = the handover id.
7. Summarize for me: result, disputed items, and the next steps you will take.
