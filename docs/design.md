# shift — design

Shift lets several AI coding agents (Claude Code, Codex, Gemini CLI, Cursor, ...) work in the
same project, sequentially or in parallel, and stay aware of each other's work.

## Principles

- **Protocol first.** Everything lives in plain files under `.shift/` in the project. Any agent
  (or human) can read them. No daemon, no database.
- **MCP is the common interface.** One MCP server (`shiftctl mcp`) exposes the tools to every
  agent. Agent-specific integrations (the Claude Code plugin) are thin adapters: hooks + commands.
- **Claims need evidence.** A handover lists what was done as individual claims. The receiving
  agent reviews each claim (`confirmed` / `disputed` / `unverified`) before trusting it.
- **Safe under concurrency.** Writes are atomic (temp file + rename); read-modify-write sections
  take a directory mutex. Locks (claims on paths) stop parallel agents from editing the same files.

## Layout

```
.shift/
  config.yml        lock_mode (deny|ask|off), lock_ttl_minutes
  .gitignore        ignores locks.json and the mutex
  handovers/<id>.md frontmatter = structured data, body = human-readable render
  reviews/<id>.md   verdict per claim of a handover
  notes/<id>.md     notes, decisions, questions, warnings; with `to` = direct message
  locks.json        active path claims (ephemeral, not committed)
  log.jsonl         append-only event log
```

The frontmatter is the source of truth; the markdown body is regenerated on every write.

## Identity

Agent name, in priority order: `SHIFT_AGENT` env var, then the MCP client name reported at
initialize (normalized: `claude-code` -> `claude`, `codex-mcp-client` -> `codex`, ...), then
`unknown`. Run two instances of the same AI in parallel by giving each its own `SHIFT_AGENT`.

## Handover lifecycle

```
open --ack--> acked --review--> verified | partial | disputed
```

- `verified`: every claim confirmed.
- `disputed`: at least one claim disputed.
- `partial`: no disputes, but some claims could not be verified.

On create, git data is attached automatically: branch, HEAD, dirty flag, and files changed since
the previous handover's HEAD (the shift's `base..head` range) plus uncommitted files.

## Locks

`shift_claim` takes paths (files or directories, relative to the project root) with a TTL. A lock
on `src/auth` covers `src/auth/login.ts`. Expired locks are dropped on read. The Claude Code
`PreToolUse` hook denies (or asks about) edits to paths locked by another agent, per `lock_mode`.

## MCP tools

| tool | purpose |
|------|---------|
| `shift_status` | overview: open handovers, unread messages, locks, recent activity |
| `shift_handover_create` | write a handover (goal, claims, not done, next steps, risks, verification) |
| `shift_handover_list` / `shift_handover_get` | browse handovers |
| `shift_handover_ack` | take ownership of a handover |
| `shift_review` | verdict per claim; sets the handover status |
| `shift_note` | add a note / decision / question / warning, optionally addressed to an agent |
| `shift_inbox` | unread notes addressed to me (marks them read) |
| `shift_notes` | list notes, filter by kind |
| `shift_claim` / `shift_release` / `shift_check` | path locks |

## Claude Code plugin

- `SessionStart` hook: injects pending handovers, unread messages, others' locks, recent decisions.
- `PreToolUse` hook on `Edit|Write|MultiEdit|NotebookEdit`: lock enforcement.
- Commands: `/shift:handover`, `/shift:review`, `/shift:status`.
- Skill `shift-protocol`: when and how to use the tools.

Other agents: add the MCP server to their config and paste `shiftctl snippet` into their
instructions file (`AGENTS.md`, `GEMINI.md`, `.cursor/rules`).

## Executable evidence

A claim may carry `cmd` (exit 0 = true). `shift_verify` runs claim commands, but only those that
match a `verify_allow` prefix and contain no shell metacharacters: the MCP server sits outside the
host agent's permission system, so anything else is listed for the agent to run with its own shell
tool. `shiftctl verify` (a human at the terminal) asks once, then runs all of them.

## Auto-claim

The `PreToolUse` hook locks each edited file for the agent (`auto: true`, short TTL renewed per
edit). `SessionEnd` releases auto locks; `shift_handover_create` releases all of the agent's locks
unless `keep_locks`. Explicit claims are never downgraded to auto.

## Compaction

Two steps, since the server has no model: `shift_compact` returns the current `SUMMARY.md` and the
foldable items (reviewed handovers + reviews, settled non-decision notes, minus the newest
`keep_last`); the agent writes the new summary and `shift_compact_commit` saves it and moves the
items to `archive/`. Decisions, open handovers and unread messages are never archived. Lookups by id
fall back to `archive/`.

## Tasks

`.shift/tasks/<id>.md`, same frontmatter-as-truth format. Take = own + doing, refused when owned by
another agent or dependencies are unfinished (`force` overrides). Dependencies are validated
(unknown, self, cycles). Handovers name tasks; the task history records the link.

## Presence

Every MCP call and hook call writes a throttled heartbeat to `presence.json`. Auto locks of agents
silent for `presence_stale_minutes` stop counting; explicit claims keep their TTL. The opt-in Stop
hook uses "still holds auto locks" as the signal for "edited without a handover".

## Track record

Computed on demand from handovers and reviews, archive included: latest review per handover,
dispute rate over checked claims only.

## Worktrees

`findRoot` falls back to the main worktree (git common dir), so linked worktrees share `.shift/`.
A `Store` has `root` (shared state) and `work` (the agent's worktree): git data, lock paths and the
edit hook use `work`; locks carry `worktree` and only conflict inside the same one. The handover
base is the previous handover on the same branch.

## Dashboard, notifications, adapters

`shiftctl ui` renders one escaped, self-contained HTML file. Notifications fire from the event log
for human-relevant events, via osascript / notify-send / an argv-list `notify_command`. Hooks take
`--format claude|gemini|codex`: Gemini wants `{decision, reason}` and a bare `additionalContext`;
Codex reads paths from `apply_patch` patch text and has no "ask". `hooks-config` prints the config
to paste: shift never edits another tool's settings. A dispute reopens the `done` tasks the
handover reported on.

## Sessions

Actor id = agent name + host PID (`claude#1471`), found by walking the process tree to the nearest
agent host; MCP server and hooks of one session share that ancestor. Locks and presence are per
actor; handover `from`/`acked_by` and note `author` keep the agent name plus an `*_instance` field,
so a sibling session can take over a handover. Records without an instance match every session.

## Antigravity

`antigravity/` is generated by the build: skills from `commands/`, hooks.json with relative
`./scripts/shift` commands (hooks run in the plugin folder), mcp_config.json running the launcher
through `sh` (`${PLUGIN_ROOT}` expands in args only). The launcher locates node without PATH.
PreToolUse must always answer a decision; context is injected with `injectSteps`.

## Later

Merge assist gated on verified handovers, git trailers, Cursor hooks adapter.
