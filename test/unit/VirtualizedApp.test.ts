import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferenceService } from "../../src/server/sdk/InferenceService.js";

mock.module("fm-serve-anywhere", () => ({
  countTokens: async (text: string, options?: { instructions?: string }) => ({
    count: text.length + (options?.instructions?.length ?? 0),
  }),
  respond: async () => ({ text: "virtualized answer" }),
  getQuotaUsage: async () => [],
  fmServeAvailable: async () => [],
}));

const { closeAppContext, createApp } = await import("../../src/server/app.js");
const dirs: string[] = [];

function makeApp(options: { contextWindow?: number; useSdkForSystem?: boolean } = {}) {
  const contextCacheDir = mkdtempSync(join(tmpdir(), "fm-server-virtualized-app-"));
  dirs.push(contextCacheDir);
  const inference = {
    contextSize: 4096,
    tokenCountForPrompt: async (text: string) => text.length,
    openSession: () => {
      throw new Error("SDK session must not open when virtualization is rejected");
    },
  } as unknown as InferenceService;
  return createApp({
    inference,
    contextCacheDir,
    contextWindow: options.contextWindow ?? 4096,
    contextOutputReserve: 10,
    useSdkForSystem: options.useSdkForSystem,
  });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function request(app: ReturnType<typeof createApp>, model: string) {
  return app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: "hello" }],
      x_context_strategy: "virtualize",
    }),
  });
}

describe("virtualized chat route", () => {
  test("rejects SDK-routed system", async () => {
    const app = makeApp({ useSdkForSystem: true });
    try {
      const response = await request(app, "system");
      expect(response.status).toBe(400);
      expect((await response.json()).error.message).toContain("fm-serve backend");
    } finally {
      closeAppContext(app);
    }
  });

  test("accepts both fm-serve models when the virtualized input plus reserve fits", async () => {
    const app = makeApp();
    try {
      for (const model of ["system", "pcc"]) {
        const response = await request(app, model);
        expect(response.status).toBe(200);
        expect((await response.json()).model).toBe(model);
      }
    } finally {
      closeAppContext(app);
    }
  });

  test("rejects a virtualized request when input and output reserve exceed budget", async () => {
    const app = makeApp({ contextWindow: 12 });
    try {
      const response = await request(app, "system");
      expect(response.status).toBe(400);
      expect((await response.json()).error.message).toContain("virtualized input budget");
    } finally {
      closeAppContext(app);
    }
  });
});
