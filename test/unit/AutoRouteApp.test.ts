// ============================================================================
// AutoRouteApp.test.ts — Automatic routing over HTTP.
//
// Assertions run in a child process because Bun's `mock.module` is
// process-wide and the other unit tests already stub `fm-serve-anywhere`.
// ============================================================================

import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const childPath = "./test/support/auto-route-child.ts";

describe("automatic routing HTTP", () => {
  test("escalates, falls back, and keeps explicit system off pcc", async () => {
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
