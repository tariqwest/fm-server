import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferenceService } from "../../src/server/sdk/InferenceService.js";

const sentChars: number[] = [];

const { defaultFmServeSocket } = await import("fm-serve-anywhere");
mock.module("fm-serve-anywhere", () => ({
  defaultFmServeSocket,
  countTokens: async (text: string, options?: { instructions?: string }) => ({
    count: text.length + (options?.instructions?.length ?? 0),
  }),
  respond: async (prompt: string, options?: { instructions?: string }) => {
    sentChars.push(prompt.length + (options?.instructions?.length ?? 0));
    return { text: "virtualized answer" };
  },
  getQuotaUsage: async () => [],
  fmServeAvailable: async () => [],
}));

const { closeAppContext, createApp } = await import("../../src/server/app.js");
const dirs: string[] = [];

function makeApp(
  options: { contextWindow?: number; useSdkForSystem?: boolean; omitWindowOverride?: boolean } = {},
) {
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
    ...(options.omitWindowOverride ? {} : { contextWindow: options.contextWindow ?? 4096 }),
    contextOutputReserve: 10,
    useSdkForSystem: options.useSdkForSystem,
  });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function request(
  app: ReturnType<typeof createApp>,
  model: string,
  content = "hello",
  strategy: "virtualize" | "compact" | "none" = "virtualize",
) {
  return app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content }],
      x_context_strategy: strategy,
    }),
  });
}

async function advertisedWindows(app: ReturnType<typeof createApp>) {
  const response = await app.request("/v1/models");
  const body = (await response.json()) as {
    data: Array<{ id: string; context_window: number }>;
  };
  return Object.fromEntries(body.data.map((model) => [model.id, model.context_window]));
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

  test("advertises per-model windows that match the next completion budget", async () => {
    const app = makeApp({ omitWindowOverride: true });
    try {
      const windows = await advertisedWindows(app);
      expect(windows.pcc).toBe(32768);
      expect(windows.system).toBeGreaterThan(0);
      expect(windows.system).toBeLessThanOrEqual(8192);
      expect(windows.system).not.toBe(32768);
    } finally {
      closeAppContext(app);
    }
  });

  test("lets a global contextWindow override win on /v1/models and virtualize", async () => {
    const app = makeApp({ contextWindow: 12 });
    try {
      const windows = await advertisedWindows(app);
      expect(windows.system).toBe(12);
      expect(windows.pcc).toBe(12);
      const response = await request(app, "pcc");
      expect(response.status).toBe(400);
    } finally {
      closeAppContext(app);
    }
  });

  test("rejects a system compact request that exceeds the 4k window minus reserve", async () => {
    const app = makeApp({ omitWindowOverride: true });
    try {
      const windows = await advertisedWindows(app);
      const overflow = "x".repeat(windows.system + 1);
      const response = await request(app, "system", overflow, "compact");
      expect(response.status).toBe(400);
      expect((await response.json()).error.message).toMatch(/budget|exceeds/i);
    } finally {
      closeAppContext(app);
    }
  });

  test("accepts a pcc virtualize request that would overflow the system window", async () => {
    const app = makeApp({ omitWindowOverride: true });
    try {
      const windows = await advertisedWindows(app);
      const payload = "x".repeat(windows.system + 64);
      const systemResponse = await request(app, "system", payload);
      expect(systemResponse.status).toBe(400);
      const pccResponse = await request(app, "pcc", payload);
      expect(pccResponse.status).toBe(200);
      expect((await pccResponse.json()).model).toBe("pcc");
    } finally {
      closeAppContext(app);
    }
  });

  test("sheds old turns to fit, and rejects before inference when the minimum cannot", async () => {
    const app = makeApp({ contextWindow: 6000 });
    const history = Array.from({ length: 20 }, (_, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      content: `turn ${index} ${"detail ".repeat(100)}`,
    }));
    const send = (content: string) =>
      app.request("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "system",
          messages: [...history, { role: "user", content }],
          x_context_strategy: "virtualize",
        }),
      });
    try {
      sentChars.length = 0;
      expect((await send("What next?")).status).toBe(200);
      expect(sentChars).toHaveLength(1);
      expect(sentChars[0]).toBeLessThanOrEqual(5990);

      sentChars.length = 0;
      const rejected = await send("y".repeat(6000));
      expect(rejected.status).toBe(400);
      expect((await rejected.json()).error.message).toMatch(
        /^Request context exceeds the virtualized input budget \(\d+ tokens\)\.$/,
      );
      expect(sentChars).toHaveLength(0);
    } finally {
      closeAppContext(app);
    }
  });
});
