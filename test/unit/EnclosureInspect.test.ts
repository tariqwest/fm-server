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

/** Call `ccr_inspect` and follow its notice until none is left. */
function follow(
  enclosure: BoundaryEnclosure,
  first: Record<string, unknown>,
  maxChars?: number,
): string[] {
  const pages: string[] = [];
  let args: string | undefined = JSON.stringify(first);
  while (args && pages.length < 500) {
    const page = enclosure.execute("ccr_inspect", args, { maxChars });
    pages.push(page);
    args = page.match(/Fetch the rest with ccr_inspect (\{.*?\})\. /)?.[1];
  }
  return pages;
}

/** Rebuild the artifact text from numbered pages. */
function rebuild(pages: string[]): string {
  const lines: string[] = [];
  for (const row of pages.flatMap((page) => page.split("\n"))) {
    const match = row.match(/^(\d+)(?:\+(\d+))?: (.*)$/);
    if (!match) continue;
    const index = Number(match[1]) - 1;
    expect(Number(match[2] ?? 0)).toBe((lines[index] ?? "").length);
    lines[index] = (lines[index] ?? "") + match[3];
  }
  return lines.join("\n");
}

describe("ccr_inspect continuation", () => {
  const minified = JSON.stringify(
    Array.from({ length: 900 }, (_, index) => ({ row: index, note: "caf\u00e9 \u{1F4E6}" })),
  );
  const artifacts: Record<string, string> = {
    "many short lines": Array.from({ length: 1500 }, (_, i) => `entry ${i} ok`).join("\n"),
    "one minified line": minified,
    "a long line between short ones": `head\n\n${minified}\ntail\n`,
    "a line cut at the cap": Array.from({ length: 200 }, (_, i) =>
      i === 119 ? `${"b".repeat(300)}FACT` : "c".repeat(95),
    ).join("\n"),
  };

  for (const [name, body] of Object.entries(artifacts)) {
    for (const maxChars of [undefined, 700]) {
      test(`reaches every character of ${name} at ${maxChars ?? "the default"} cap`, () => {
        const { store, enclosure } = makeEnclosure();
        try {
          const id = store.put(body, "turn");
          for (const range of [{}, { start: 1, end: body.split("\n").length }]) {
            const pages = follow(enclosure, { id, ...range }, maxChars);
            expect(rebuild(pages)).toBe(body);
            for (const page of pages) {
              const text = page.replace(/\n\[Result truncated[^\n]*$/, "");
              expect(text.length).toBeLessThanOrEqual(maxChars ?? 12_000);
              expect(text.isWellFormed()).toBe(true);
            }
          }
        } finally {
          store.close();
        }
      });
    }
  }

  test("a query searches the whole artifact and excerpts long lines", () => {
    const { store, enclosure } = makeEnclosure();
    const run = (args: Record<string, unknown>) =>
      enclosure.execute("ccr_inspect", JSON.stringify(args));
    try {
      const lines = store.put(`${"filler\n".repeat(5000)}code=WH-7731`, "turn");
      expect(run({ id: lines, query: "wh-7731" })).toContain("5001: code=WH-7731");
      const line = store.put(`${"x".repeat(50_000)}code=WH-7731${"y".repeat(50_000)}`, "turn");
      const excerpt = run({ id: line, query: "code=" });
      expect(excerpt).toContain("1+49800: ");
      expect(excerpt).toContain("code=WH-7731");
      expect(excerpt.length).toBeLessThan(1000);
      expect(run({ id: line, query: "a.c(" })).toContain("No text matches");
    } finally {
      store.close();
    }
  });

  test("query pages reach every match", () => {
    const { store, enclosure } = makeEnclosure();
    try {
      const body = Array.from({ length: 300 }, (_, i) => `${"z".repeat(500)}hit#${i};`).join("");
      const id = store.put(`${body}\nhit#300;`, "turn");
      const pages = follow(enclosure, { id, query: "hit#" }, 900).join("\n");
      for (let i = 0; i <= 300; i += 1) expect(pages).toContain(`hit#${i};`);
    } finally {
      store.close();
    }
  });

  test("out-of-range requests say so instead of returning nothing", () => {
    const { store, enclosure } = makeEnclosure();
    try {
      const id = store.put("one\ntwo", "turn");
      const run = (args: Record<string, unknown>) =>
        enclosure.execute("ccr_inspect", JSON.stringify({ id, ...args }));
      expect(run({ start: 9 })).toContain("2 lines");
      expect(run({ start: 1, offset: 50 })).toContain("3 characters");
    } finally {
      store.close();
    }
  });
});
