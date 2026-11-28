import { defineConfig } from "vitest/config";

export default defineConfig({
  // tests run inside an agent host (e.g. Claude Code): turn off host-PID instance detection so
  // agent names stay plain; instance behaviour is tested with explicit actor ids
  test: { env: { SHIFT_INSTANCE: "" } },
});
