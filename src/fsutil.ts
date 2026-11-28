import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/** Write a file atomically: write to a temp file in the same dir, then rename over the target. */
export function writeAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

export function readIfExists(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Cross-process mutex using mkdir (atomic on all platforms).
 * A mutex older than `staleMs` is assumed abandoned and broken.
 */
export function withMutex<T>(dir: string, fn: () => T, opts: { timeoutMs?: number; staleMs?: number } = {}): T {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const staleMs = opts.staleMs ?? 10000;
  const lockDir = path.join(dir, ".mutex");
  fs.mkdirSync(dir, { recursive: true });
  const start = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        const age = Date.now() - fs.statSync(lockDir).mtimeMs;
        if (age > staleMs) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue; // vanished between mkdir and stat
      }
      if (Date.now() - start > timeoutMs) throw new Error(`shift: timed out waiting for ${lockDir}`);
      sleepSync(15 + Math.random() * 25);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

let lastMs = 0;

/**
 * Sortable, collision-resistant id: <prefix>-YYYYMMDD-HHMMSSmmm-xxxx (UTC).
 * Strictly increasing within a process, so ids sort in creation order even within one millisecond.
 */
export function newId(prefix: string, now = new Date()): string {
  const ms = Math.max(now.getTime(), lastMs + 1);
  lastMs = ms;
  const iso = new Date(ms).toISOString(); // 2026-11-28T14:30:12.345Z
  const stamp = iso.slice(0, 10).replace(/-/g, "") + "-" + iso.slice(11, 23).replace(/[:.]/g, "");
  return `${prefix}-${stamp}-${crypto.randomBytes(2).toString("hex")}`;
}
