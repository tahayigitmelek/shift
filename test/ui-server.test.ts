import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { Store } from "../src/store.js";
import { startUiServer } from "../src/ui-server.js";

let root: string;
let store: Store;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "shift-ui-"));
  store = new Store(root);
  store.init();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("interactive UI server & handover management", () => {
  it("updates config, closes open handovers, deletes handovers and purges superseded via HTTP API", async () => {
    const h1 = store.createHandover("codex#1", { goal: "First" });
    const h2 = store.createHandover("codex#1", { goal: "Second (supersedes First)" });
    const h3 = store.createHandover("claude#2", { goal: "Open handover" });
    expect(store.getHandover(h1.id).status).toBe("superseded");

    const srv = await startUiServer(store, { writeInfo: false });
    try {
      const htmlRes = await fetch(srv.url);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain('id="cfg-form"');
      expect(html).toContain('id="stop-server"');
      expect(html).toContain("Close handover");
      expect(html).toContain("purge-superseded");

      const cfgRes = await fetch(`${srv.url}api/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          auto_handover: "off",
          lock_mode: "ask",
          auto_claim: false,
          notify: true,
          handover_interval_minutes: 30,
          compact_threshold: 10,
        }),
      });
      expect(cfgRes.status).toBe(200);
      expect(store.config()).toMatchObject({
        auto_handover: "off",
        lock_mode: "ask",
        auto_claim: false,
        notify: true,
        handover_interval_minutes: 30,
        compact_threshold: 10,
      });

      const closeRes = await fetch(`${srv.url}api/handovers/${encodeURIComponent(h3.id)}/close`, { method: "POST" });
      expect(closeRes.status).toBe(200);
      expect(store.getHandover(h3.id).status).toBe("closed");

      const purgeRes = await fetch(`${srv.url}api/handovers/purge-superseded`, { method: "POST" });
      expect(purgeRes.status).toBe(200);
      const purgeJson = (await purgeRes.json()) as { deleted: string[] };
      expect(purgeJson.deleted).toEqual([h1.id]);

      const delRes = await fetch(`${srv.url}api/handovers/${encodeURIComponent(h2.id)}/delete`, { method: "POST" });
      expect(delRes.status).toBe(200);
      expect(store.listHandovers().map((h) => h.id)).toEqual([h3.id]);
    } finally {
      await srv.close();
    }
  });

  it("supports CLI handover-close, handover-purge and handover-delete", async () => {
    const h1 = store.createHandover("codex#1", { goal: "Old" });
    const h2 = store.createHandover("codex#1", { goal: "Current" });
    const prevRoot = process.env.SHIFT_ROOT;
    process.env.SHIFT_ROOT = root;
    try {
      expect(await main(["handover-close", h2.id])).toBe(0);
      expect(store.getHandover(h2.id).status).toBe("closed");

      expect(await main(["handover-purge"])).toBe(0);
      expect(store.listHandovers().map((h) => h.id)).toEqual([h2.id]);
      expect(() => store.getHandover(h1.id)).toThrow();

      expect(await main(["handover-delete", h2.id])).toBe(0);
      expect(store.listHandovers()).toEqual([]);
    } finally {
      if (prevRoot === undefined) delete process.env.SHIFT_ROOT;
      else process.env.SHIFT_ROOT = prevRoot;
    }
  });

  it("shuts down via POST /api/shutdown and handles ui --stop when idle", async () => {
    let shutdownCalled = false;
    const srv = await startUiServer(store, {
      writeInfo: false,
      idleTimeoutMs: 0,
      onShutdown: () => {
        shutdownCalled = true;
      },
    });
    const res = await fetch(`${srv.url}api/shutdown`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, stopping: true });

    for (let i = 0; i < 30 && !shutdownCalled; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(shutdownCalled).toBe(true);
    await expect(fetch(srv.url)).rejects.toThrow();

    const prevRoot = process.env.SHIFT_ROOT;
    process.env.SHIFT_ROOT = root;
    try {
      expect(await main(["ui", "--stop"])).toBe(0);
    } finally {
      if (prevRoot === undefined) delete process.env.SHIFT_ROOT;
      else process.env.SHIFT_ROOT = prevRoot;
    }
  });

  it("auto-closes after idleTimeoutMs only when no agents are active", async () => {
    store.touch("codex#1", 0);
    let shutdownCount = 0;
    const srv = await startUiServer(store, {
      writeInfo: false,
      idleTimeoutMs: 60,
      onShutdown: () => {
        shutdownCount++;
      },
    });
    try {
      // With an active agent, the server stays alive past idleTimeoutMs
      await new Promise((r) => setTimeout(r, 120));
      expect(shutdownCount).toBe(0);

      // Once the agent ends its session, the idle timer triggers shutdown
      store.endSession("codex#1");
      for (let i = 0; i < 30 && shutdownCount === 0; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(shutdownCount).toBe(1);
    } finally {
      await srv.close();
    }
  });
});
