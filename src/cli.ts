import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { ANTIGRAVITY_ALLOW, codexFailsClosed, codexPreToolDeny, heartbeat, type HookFormat, turnEnd, preToolUse, sessionEnd, sessionStart, stop } from "./hooks.js";
import { hooksConfig, hooksConfigHint } from "./hooksconfig.js";
import { agentStats, renderStats } from "./stats.js";
import { resolveAgent } from "./identity.js";
import { runMcp } from "./mcp.js";
import { appendSnippet, SNIPPET } from "./snippet.js";
import { normalizeAutoHandover, openStore } from "./store.js";
import { openDashboardOnce, openFile, writeDashboard } from "./dashboard.js";
import { ensureUiServerDaemon, startUiServer, stopUiServer } from "./ui-server.js";
import { renderNote } from "./render.js";
import { addWorktree, listWorktrees, removeWorktree, worktreeBase } from "./worktree.js";
import { statusText } from "./summary.js";
import { renderChecks, runChecks, verdictsFrom } from "./verify.js";
import { reviewAndSync } from "./tasks.js";
import { banner, c, fail, info, ok, rule, styleStatus, styleUsage, tagStatuses } from "./term.js";

const USAGE = `shift changes for AI coding agents

Usage:
  shiftctl mcp                          start the MCP server (stdio)
  shiftctl init [--agents-md FILE]      create .shift/ (and append the protocol to FILE, e.g. AGENTS.md)
  shiftctl status [--agent NAME]        show pending handovers, messages, locks
  shiftctl worktree add NAME [--base REF]   new git worktree on branch shift/NAME, sharing .shift/
  shiftctl worktree list | remove NAME [--force]
  shiftctl ui [--open] [--serve] [--stop] [--port N] [--watch [SECONDS]] [--out FILE]
                                        Interactive HTML dashboard (or static snapshot with --out)
  shiftctl note "TEXT" [--to AGENT|all] [--kind KIND] [--ref ID]
                                        leave a note or message for the agents (as "human")
  shiftctl inbox                        read messages agents sent to "human"
  shiftctl stats                        per-agent track record: confirmed / disputed claims, dispute rate
  shiftctl snippet                      print the instructions block for AGENTS.md / GEMINI.md
  shiftctl verify ID [--yes] [--record] [--agent NAME]
                                        run the claim commands of a handover (asks first unless --yes);
                                        --record writes the result as a review by NAME (default human)
  shiftctl hooks-config gemini|codex|antigravity   print the hooks block for that agent's config
  shiftctl hook session-start --agent NAME [--format claude|gemini|codex]
  shiftctl hook pre-tool-use --agent NAME [--format claude|gemini|codex]
  shiftctl hook session-end --agent NAME
  shiftctl hook heartbeat --agent NAME     mark the session alive, remember the prompt (turn start)
  shiftctl hook turn-end --agent NAME      handover check at turn end (asks the agent or drafts one)
  shiftctl hook stop --agent NAME

  shiftctl handover [GOAL] [--to AGENT|all] [--done TEXT...] [--not-done TEXT...] [--next TEXT...] [--risk TEXT...] [--tasks ID,...] [--keep-locks] [--agent NAME]
  shiftctl handover-close ID [--agent NAME]
  shiftctl handover-delete ID
  shiftctl handover-purge
  shiftctl auto-handover [ask|draft|off|auto|manual]

Env: SHIFT_AGENT overrides the agent name, SHIFT_ROOT overrides the project root, SHIFT_AUTO_HANDOVER overrides auto_handover.`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function flags(args: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1] !== undefined) out.push(args[++i]);
  }
  return out;
}

function positionalArgs(args: string[], valueFlags: Set<string>, boolFlags: Set<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (valueFlags.has(a)) {
      i++;
      continue;
    }
    if (boolFlags.has(a)) continue;
    out.push(a);
  }
  return out;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "mcp":
      await runMcp();
      return -1; // keep running
    case "init": {
      const store = openStore();
      store.init();
      console.log(ok(`set up ${c.bold(store.dir)}`));
      const md = flag(rest, "--agents-md");
      if (md) console.log(ok(appendSnippet(path.resolve(store.root, md))));
      console.log(info("settings: .shift/config.yml · dashboard: shiftctl ui --open"));
      return 0;
    }
    case "status":
      console.log(styleStatus(statusText(openStore(), resolveAgent(flag(rest, "--agent") ?? "human"))));
      return 0;
    case "verify": {
      const id = rest.find((a) => !a.startsWith("--"));
      if (!id) throw new Error("usage: shiftctl verify ID [--yes] [--record] [--agent NAME]");
      const store = openStore();
      const h = store.getHandover(id);
      const cmds = h.done.map((c, i) => (c.cmd ? `  ${i}. ${c.cmd}` : "")).filter(Boolean);
      if (!cmds.length) {
        console.log(info(`${id} has no claim commands.`));
        return 0;
      }
      console.log(`${c.bold(`Commands from ${h.from}'s handover ${id}`)} ${c.dim(`(run in ${store.root})`)}\n${c.text(cmds.join("\n"))}`);
      if (!rest.includes("--yes")) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const answer = await rl.question("Run them? [y/N] ");
        rl.close();
        if (!/^y(es)?$/i.test(answer.trim())) return 1;
      }
      const cfg = store.config();
      const results = runChecks(h, store.root, { mode: "all", allow: [], timeoutSeconds: cfg.verify_timeout_seconds });
      console.log(
        renderChecks(results)
          .replace(/^(\s+- )PASS/gm, (_, p) => p + c.lime("PASS"))
          .replace(/^(\s+- )(FAIL \(exit \d+\)|TIMEOUT)/gm, (_, p, s) => p + c.err(s))
          .replace(/^(\s+- )NOT RUN/gm, (_, p) => p + c.dim("NOT RUN")),
      );
      if (rest.includes("--record")) {
        const agent = resolveAgent(flag(rest, "--agent") ?? "human");
        const { review: r, reopened } = reviewAndSync(store, agent, id, { verdicts: verdictsFrom(results), summary: `shiftctl verify by ${agent}` });
        console.log(ok(tagStatuses(`recorded review ${r.id} [${r.result}]${reopened.length ? `; reopened ${reopened.map((t) => t.id).join(", ")}` : ""}`)));
      }
      return results.some((r) => r.ran && r.exit !== 0) ? 2 : 0;
    }
    case "worktree": {
      const store = openStore();
      const [sub, name] = rest;
      const agent = resolveAgent(flag(rest, "--agent") ?? "human");
      if (sub === "add" && name) {
        const wt = addWorktree(store, agent, name, flag(rest, "--base"));
        console.log(`${ok(`created ${c.bold(wt.path)} on branch ${c.lime(wt.branch!)}`)}\n${info("start an agent there, for example:")}\n  ${c.text(`cd ${wt.path} && SHIFT_AGENT=${name} claude`)}`);
        return 0;
      }
      if (sub === "remove" && name) {
        console.log(ok(`removed ${removeWorktree(store, agent, name, rest.includes("--force"))} ${c.dim(`(branch shift/${name} kept)`)}`));
        return 0;
      }
      if (sub === "list" || sub === undefined) {
        const base = worktreeBase(store);
        for (const w of listWorktrees(store))
          console.log(`${w.main ? c.dim("main ") : w.path.startsWith(base + path.sep) ? c.lime("shift") : c.dim("other")}  ${c.text((w.branch ?? "(detached)").padEnd(24))}  ${c.dim(w.path)}`);
        return 0;
      }
      throw new Error("usage: shiftctl worktree add NAME [--base REF] | list | remove NAME [--force]");
    }
    case "ui": {
      const store = openStore();
      if (!store.initialized) throw new Error(`shift: no .shift/ in ${store.root}; run shiftctl init`);
      if (rest.includes("--stop")) {
        const res = await stopUiServer(store);
        console.log(
          res.stopped
            ? ok(`stopped interactive ui (pid ${res.pid}, port ${res.port})`)
            : info("no running interactive ui server"),
        );
        return 0;
      }
      const outFlag = flag(rest, "--out");
      if (rest.includes("--serve")) {
        const port = Number(flag(rest, "--port")) || 0;
        const srv = await startUiServer(store, { port, onShutdown: () => process.exit(0) });
        console.log(`${ok(`interactive ui ${c.bold(srv.url)}`)} ${c.dim("· Ctrl+C to stop")}`);
        if (rest.includes("--open")) openDashboardOnce(store, srv.url, rest.includes("--force"));
        return -1;
      }
      const wi = rest.indexOf("--watch");
      const watch = wi >= 0 ? Number(rest[wi + 1]) || 5 : 0;
      const render = () => writeDashboard(store, { out: outFlag, refreshSeconds: watch || undefined });
      // --watch also re-renders on a timer, so time-based state (presence, lock expiry) stays fresh
      const out = render();
      console.log(ok(`dashboard ${c.bold(out)}`));
      if (rest.includes("--open")) {
        if (outFlag) {
          openFile(out);
        } else {
          const url = await ensureUiServerDaemon(store);
          const target = url ?? out;
          if (url) console.log(ok(`interactive ui ${c.bold(url)}`));
          if (!openDashboardOnce(store, target, rest.includes("--force")))
            console.log(info("already opened in the last minute; same live page (use --force for a new tab)"));
        }
      }
      if (!watch) return 0;
      console.log(`${c.lime("■")} ${c.lime(`live · every ${watch}s`)} ${c.dim("· Ctrl+C to stop")}`);
      setInterval(() => {
        try {
          render();
        } catch (err) {
          console.error(fail((err as Error).message));
        }
      }, watch * 1000);
      return -1;
    }
    case "note": {
      // a human talking to the agents: shiftctl note "use pnpm" --kind decision --to codex
      const text = rest.find((a, i) => !a.startsWith("--") && !["--to", "--kind", "--agent", "--ref"].includes(rest[i - 1]));
      if (!text) throw new Error('usage: shiftctl note "TEXT" [--to AGENT|all] [--kind note|decision|question|answer|warning] [--ref ID]');
      const kind = (flag(rest, "--kind") ?? "note") as "note";
      if (!["note", "decision", "question", "answer", "warning"].includes(kind)) throw new Error(`shift: unknown kind "${kind}"`);
      const n = openStore().addNote(resolveAgent(flag(rest, "--agent") ?? "human"), { text, kind, to: flag(rest, "--to"), ref: flag(rest, "--ref") });
      console.log(ok(`saved ${n.id}`));
      return 0;
    }
    case "inbox": {
      const notes = openStore().readInbox(resolveAgent(flag(rest, "--agent") ?? "human"));
      console.log(notes.length ? notes.map((n) => `${c.lime("■")} ${c.dim(n.id)}\n${renderNote(n)}`).join(`\n${rule()}\n`) : info("inbox empty"));
      return 0;
    }
    case "hooks-config": {
      const host = rest.find((a) => !a.startsWith("--"));
      if (host !== "gemini" && host !== "codex" && host !== "antigravity")
        throw new Error("usage: shiftctl hooks-config gemini|codex|antigravity [--bin PATH]");
      // JSON on stdout (pipe it into a file), the how-to on stderr
      console.error(info(hooksConfigHint(host)));
      console.log(hooksConfig(host, flag(rest, "--bin") ?? process.argv[1]));
      return 0;
    }
    case "stats":
      console.log(renderStats(agentStats(openStore())));
      return 0;
    case "auto-handover": {
      const store = openStore();
      const rawMode = rest[0];
      const describe = (m: string) => `${m} (${m === "off" ? "manual" : "auto"})`;
      if (!rawMode) {
        const current = store.config().auto_handover;
        const envNote = process.env.SHIFT_AUTO_HANDOVER?.trim() ? ` [env SHIFT_AUTO_HANDOVER=${process.env.SHIFT_AUTO_HANDOVER}]` : "";
        console.log(`auto_handover: ${describe(current)}${envNote}`);
        return 0;
      }
      const mode = normalizeAutoHandover(rawMode);
      const updated = store.setConfig({ auto_handover: mode });
      console.log(`auto_handover: ${describe(updated.auto_handover)}`);
      return 0;
    }
    case "handover": {
      const store = openStore();
      const goalParts = positionalArgs(
        rest,
        new Set(["--to", "--done", "--not-done", "--next", "--risk", "--tasks", "--agent"]),
        new Set(["--keep-locks"]),
      );
      const goal = goalParts.join(" ").trim() || "Manual handover";
      const h = store.createHandover(resolveAgent(flag(rest, "--agent") ?? "human"), {
        goal,
        to: flag(rest, "--to"),
        done: flags(rest, "--done").map((text) => ({ text })),
        not_done: flags(rest, "--not-done"),
        next_steps: flags(rest, "--next"),
        risks: flags(rest, "--risk"),
        tasks: flag(rest, "--tasks")
          ?.split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        keep_locks: rest.includes("--keep-locks"),
        auto: false,
      });
      console.log(`Created handover ${h.id} (to: ${h.to}): ${h.goal}`);
      return 0;
    }
    case "handover-close": {
      const id = rest[0];
      if (!id) throw new Error("usage: shiftctl handover-close ID [--agent NAME]");
      const h = openStore().closeHandover(resolveAgent(flag(rest, "--agent") ?? "human"), id);
      console.log(`Closed handover ${h.id} (status: ${h.status})`);
      return 0;
    }
    case "handover-delete": {
      const id = rest[0];
      if (!id) throw new Error("usage: shiftctl handover-delete ID");
      openStore().deleteHandover(id, resolveAgent(flag(rest, "--agent") ?? "human"));
      console.log(`Deleted handover ${id}`);
      return 0;
    }
    case "handover-purge": {
      const deleted = openStore().deleteSupersededHandovers(resolveAgent(flag(rest, "--agent") ?? "human"));
      console.log(deleted.length ? `Deleted ${deleted.length} superseded handover(s): ${deleted.join(", ")}` : "No superseded handovers.");
      return 0;
    }
    case "snippet":
      process.stdout.write(SNIPPET);
      return 0;
    case "hook": {
      const agent = flag(rest, "--agent");
      const fmt = (flag(rest, "--format") ?? "claude") as HookFormat;
      // Keep hooks non-fatal to the host; Codex edit-lock failures are denied below.
      try {
        if (!["claude", "gemini", "codex", "antigravity"].includes(fmt)) throw new Error(`unknown --format "${fmt}"`);
        const out =
          rest[0] === "session-start"
            ? sessionStart(agent, undefined, fmt)
            : rest[0] === "pre-tool-use"
              ? preToolUse(agent, undefined, fmt)
              : rest[0] === "session-end"
                ? sessionEnd(agent)
                : rest[0] === "heartbeat"
                  ? heartbeat(agent)
                  : rest[0] === "turn-end"
                    ? turnEnd(agent, undefined, fmt)
                : rest[0] === "stop" && fmt === "claude"
                  ? stop(agent)
                  : undefined;
        if (out) process.stdout.write(out);
      } catch (err) {
        const message = (err as Error).message;
        // Codex hooks run in the session cwd; fail closed only where shift enforces locks
        if (fmt === "codex" && rest[0] === "pre-tool-use" && codexFailsClosed(process.cwd())) {
          process.stdout.write(codexPreToolDeny(`shift lock check failed; edit blocked: ${message}`));
        } else if (fmt === "antigravity" && rest[0] === "pre-tool-use") {
          process.stdout.write(ANTIGRAVITY_ALLOW); // a decision is required; fail open like Claude and Gemini
        }
        process.stderr.write(`shift hook error: ${message}\n`);
      }
      return 0;
    }
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(`\n${banner()}\n\n${styleUsage(USAGE)}\n`);
      return 0;
    default:
      console.error(`${fail(`unknown command "${cmd}"`)}\n\n${styleUsage(USAGE)}`);
      return 1;
  }
}

if (!process.env.VITEST) {
  main(process.argv.slice(2)).then(
    (code) => {
      if (code >= 0) process.exit(code);
    },
    (err) => {
      console.error(fail(String(err instanceof Error ? err.message : err)));
      process.exit(1);
    },
  );
}
