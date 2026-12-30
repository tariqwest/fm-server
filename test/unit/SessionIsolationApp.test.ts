// ============================================================================
// SessionIsolationApp.test.ts — Concurrent CCR sessions stay isolated.
//
// Assertions run in a child process because Bun's `mock.module` is
// process-wide and the other unit tests already stub `fm-serve-anywhere`.
// ============================================================================

import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const childPath = "./test/support/session-isolation-child.ts";

describe("CCR session isolation HTTP", () => {
  test("two session IDs sharing a cache cannot inspect each other's artifacts", async () => {
    const proc = Bun.spawn(["bun", "test", childPath], {
      cwd: repoRoot,
      env: { ...process.env, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const output = `${stdout}\n${stderr}`;
    if (code !== 0) {
      console.log(output);
    }
    expect(code).toBe(0);
    expect(output).toMatch(/0 fail/);
  }, 60_000);
});
