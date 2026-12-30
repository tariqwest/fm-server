import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveContextConfig } from "../../src/server/context/config.js";
import { BoundaryEnclosure } from "../../src/server/context/enclosure.js";
import { ContextStore } from "../../src/server/context/store.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeEnclosure(): { store: ContextStore; enclosure: BoundaryEnclosure } {
  const dir = mkdtempSync(join(tmpdir(), "fm-enclosure-inspect-"));
  dirs.push(dir);
  const store = new ContextStore(resolveContextConfig({ contextCacheDir: dir }));
  return { store, enclosure: new BoundaryEnclosure(store) };
}

describe("ccr_inspect line numbers", () => {
  test("query matches keep the original artifact line number", () => {
    const { store, enclosure } = makeEnclosure();
    try {
      const lines = Array.from({ length: 40 }, (_, index) =>
        index === 36 ? "needle-on-line-37" : `filler line ${index + 1}`,
      );
      const id = store.put(lines.join("\n"), "turn");
      const result = enclosure.execute(
        "ccr_inspect",
        JSON.stringify({ id, start: 1, end: 40, query: "needle-on-line-37" }),
      );
      expect(result).toContain("37: needle-on-line-37");
      expect(result).not.toContain("1: needle-on-line-37");
    } finally {
      store.close();
    }
  });
});
