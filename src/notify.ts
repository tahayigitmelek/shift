import { spawn } from "node:child_process";
import type { Config, Event } from "./types.js";

/** Events a human wants to hear about. Returns the notification text, or undefined to stay quiet. */
export function notificationFor(ev: Event): string | undefined {
  const who = ev.agent;
  if (ev.type === "handover.create") return `${who} handed over ${ev.summary}`;
  if (ev.type === "handover.review" && ev.summary.startsWith("disputed")) return `${who} disputed a handover: ${ev.summary}`;
  if (ev.type === "task.reopen") return `Task reopened: ${ev.summary}`;
  if (ev.type === "note.question" || ev.type === "note.warning") return `${who} (${ev.type.slice(5)}): ${ev.summary}`;
  if (ev.type.startsWith("note.") && /^→ (human|all):/.test(ev.summary)) return `${who}: ${ev.summary}`;
  return undefined;
}

/**
 * Fire-and-forget desktop notification. notify_command (argv list) wins; title and message are
 * appended as two extra arguments, never interpolated into a shell string.
 */
export function sendNotification(cfg: Config, message: string, title = "shift"): void {
  const custom = cfg.notify_command?.length ? cfg.notify_command : undefined;
  const [cmd, ...args] = custom
    ? [...custom, title, message]
    : process.platform === "darwin"
      ? ["osascript", "-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", title, message]
      : process.platform === "linux"
        ? ["notify-send", title, message]
        : [];
  if (!cmd) return;
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {}); // missing binary: stay silent
    child.unref();
  } catch {
    // notifications are best effort
  }
}
