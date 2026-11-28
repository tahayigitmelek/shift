---
name: shift-plan
description: "Split a piece of work into tasks on the shared board so several agents can pick them up"
---

Plan this work as tasks on the shift board: (whatever the user typed after the command, if anything)

1. Call `shift_task_list` (scope `all`) so you do not duplicate existing tasks.
2. Read enough of the code to split the work well. Prefer tasks that one agent can finish and verify on its own, and that touch separate files or directories, so agents can work in parallel without lock conflicts.
3. Add each task with `shift_task_add`: a short imperative title, a description with the acceptance check (how the next agent will know it is done), and `depends_on` for real ordering constraints only.
4. Do not take or start any task unless I ask.
5. Show me the resulting board as a short list: id, title, dependencies.
