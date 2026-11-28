---
name: shift-init
description: "Set up shift in this project (.shift/ and the protocol block for other agents)"
---

Set up shift in this project by calling `shift_init`.

- If I named files ((whatever the user typed after the command, if anything)), pass them as `instruction_files`.
- Otherwise call it without `instruction_files`: it uses `AGENTS.md`, plus `GEMINI.md` if that exists.

Then show me in a few lines what was created or changed, and that the settings are in `.shift/config.yml` (lock mode, auto-claim, `verify_allow`, notifications). Do not change any setting unless I ask.
