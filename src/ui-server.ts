import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { writeAtomic } from "./fsutil.js";
import { isPidAlive } from "./identity.js";
import { normalizeAutoHandover, Store } from "./store.js";
import { renderDashboard } from "./dashboard.js";
import type { Config, LockMode } from "./types.js";

export interface UiServerInfo {
  pid: number;
  port: number;
  url: string;
  started_at: string;
}

export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;

const serverFile = (store: Store) => path.join(store.dir, "ui-server.json");

export function getLiveUiServer(store: Store): UiServerInfo | undefined {
  const file = serverFile(store);
  try {
    const info = JSON.parse(fs.readFileSync(file, "utf8")) as UiServerInfo;
    if (info.pid && info.url && isPidAlive(info.pid)) return info;
  } catch {
    // not running or unreadable
  }
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {}
  return undefined;
}

export async function stopUiServer(store: Store): Promise<{ stopped: boolean; pid?: number; port?: number }> {
  const info = getLiveUiServer(store);
  if (!info) return { stopped: false };
  try {
    process.kill(info.pid, "SIGTERM");
  } catch {
    // process may have exited right before kill
  }
  for (let i = 0; i < 20; i++) {
    if (!isPidAlive(info.pid)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  try {
    if (!isPidAlive(info.pid) && fs.existsSync(serverFile(store))) {
      fs.unlinkSync(serverFile(store));
    }
  } catch {}
  return { stopped: true, pid: info.pid, port: info.port };
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 65_536) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("Expected JSON object"));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function sanitizeConfigPatch(body: Record<string, unknown>): Partial<Config> {
  const patch: Partial<Config> = {};
  if (body.auto_handover !== undefined) {
    patch.auto_handover = normalizeAutoHandover(body.auto_handover);
  }
  if (body.lock_mode !== undefined) {
    const lm = String(body.lock_mode);
    if (lm !== "deny" && lm !== "ask" && lm !== "off") {
      throw new Error(`Invalid lock_mode "${lm}". Use: deny, ask, off.`);
    }
    patch.lock_mode = lm as LockMode;
  }
  if (body.auto_claim !== undefined) patch.auto_claim = Boolean(body.auto_claim);
  if (body.notify !== undefined) patch.notify = Boolean(body.notify);
  if (body.handover_interval_minutes !== undefined) {
    const n = Number(body.handover_interval_minutes);
    if (!Number.isFinite(n) || n < 0) throw new Error("handover_interval_minutes must be >= 0");
    patch.handover_interval_minutes = Math.round(n);
  }
  if (body.compact_threshold !== undefined) {
    const n = Number(body.compact_threshold);
    if (!Number.isFinite(n) || n < 1) throw new Error("compact_threshold must be >= 1");
    patch.compact_threshold = Math.round(n);
  }
  return patch;
}

export async function startUiServer(
  store: Store,
  opts: { port?: number; writeInfo?: boolean; idleTimeoutMs?: number; onShutdown?: () => void } = {},
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  let lastActivity = Date.now();
  let closed = false;
  let idleTimer: NodeJS.Timeout | undefined;
  let closeFn: () => Promise<void>;

  const triggerShutdown = () => {
    void closeFn().then(() => {
      opts.onShutdown?.();
    });
  };

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    const method = (req.method ?? "GET").toUpperCase();
    try {
      if (method === "GET" && (urlPath === "/" || urlPath === "/index.html")) {
        const html = renderDashboard(store, { refreshSeconds: 5, interactive: true });
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      if (method === "POST" && urlPath === "/api/shutdown") {
        json(res, 200, { ok: true, stopping: true });
        res.once("finish", () => triggerShutdown());
        return;
      }

      // Interactive mutations count as user activity and reset the idle timer
      if (method !== "GET" && method !== "HEAD") {
        lastActivity = Date.now();
      }

      if (method === "POST" && urlPath === "/api/config") {
        const body = await readJsonBody(req);
        const patch = sanitizeConfigPatch(body);
        const config = store.setConfig(patch);
        json(res, 200, { ok: true, config });
        return;
      }

      if (method === "POST" && urlPath === "/api/handovers/purge-superseded") {
        const deleted = store.deleteSupersededHandovers("human");
        json(res, 200, { ok: true, deleted });
        return;
      }

      const closeMatch = urlPath.match(/^\/api\/handovers\/([^/]+)\/close$/);
      if (method === "POST" && closeMatch) {
        const id = decodeURIComponent(closeMatch[1]);
        const handover = store.closeHandover("human", id);
        json(res, 200, { ok: true, handover });
        return;
      }

      const deletePostMatch = urlPath.match(/^\/api\/handovers\/([^/]+)\/delete$/);
      const deleteMethodMatch = method === "DELETE" ? urlPath.match(/^\/api\/handovers\/([^/]+)$/) : null;
      const delMatch = (method === "POST" ? deletePostMatch : null) ?? deleteMethodMatch;
      if (delMatch) {
        const id = decodeURIComponent(delMatch[1]);
        store.deleteHandover(id, "human");
        json(res, 200, { ok: true, id });
        return;
      }

      json(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      json(res, 400, { ok: false, error: (err as Error).message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const url = `http://127.0.0.1:${port}/`;

  if (opts.writeInfo !== false) {
    const info: UiServerInfo = { pid: process.pid, port, url, started_at: new Date().toISOString() };
    writeAtomic(serverFile(store), JSON.stringify(info, null, 2));
  }

  const cleanup = () => {
    if (opts.writeInfo === false) return;
    try {
      const raw = JSON.parse(fs.readFileSync(serverFile(store), "utf8")) as UiServerInfo;
      if (raw.pid === process.pid) fs.unlinkSync(serverFile(store));
    } catch {}
  };

  closeFn = () => {
    if (closed) return Promise.resolve();
    closed = true;
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = undefined;
    }
    process.removeListener("SIGINT", cleanup);
    process.removeListener("SIGTERM", cleanup);
    process.removeListener("exit", cleanup);
    cleanup();
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Force-close keep-alive sockets so shutdown does not stall
      server.closeIdleConnections?.();
    });
  };

  if (idleTimeoutMs > 0) {
    const checkMs = Math.min(30_000, Math.max(10, Math.floor(idleTimeoutMs / 4)));
    idleTimer = setInterval(() => {
      try {
        if (store.activeAgents().length > 0) {
          lastActivity = Date.now();
          return;
        }
      } catch {
        // if presence cannot be read, fall back to activity timestamp
      }
      if (Date.now() - lastActivity >= idleTimeoutMs) {
        triggerShutdown();
      }
    }, checkMs);
    idleTimer.unref();
  }

  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);
  process.once("exit", cleanup);

  return {
    url,
    port,
    close: closeFn,
  };
}

export async function ensureUiServerDaemon(store: Store): Promise<string | undefined> {
  const existing = getLiveUiServer(store);
  if (existing) return existing.url;

  const entry = process.argv[1];
  if (!entry || entry.endsWith(".ts")) return undefined;

  try {
    const child = spawn(process.execPath, [entry, "ui", "--serve"], {
      cwd: store.root,
      env: { ...process.env, SHIFT_ROOT: store.root },
      detached: true,
      stdio: "ignore",
    });
    child.unref();

    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const live = getLiveUiServer(store);
      if (live) return live.url;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
