// ============================================================================
// session-isolation-child.ts — HTTP checks that two CCR sessions cannot share
// artifacts, even when they share a cache directory.
// ============================================================================

import { expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferenceService } from "../../src/server/sdk/InferenceService.js";

const respondCalls: Array<{ prompt: string; instructions?: string }> = [];

mock.module("fm-serve-anywhere", () => ({
  countTokens: async (text: string, options?: { instructions?: string }) => ({
    count: Math.ceil((text.length + (options?.instructions?.length ?? 0)) / 4),
  }),
  respond: async (prompt: string, options?: { instructions?: string }) => {
    respondCalls.push({ prompt, instructions: options?.instructions });
    return { text: "session answer" };
  },
  getQuotaUsage: async () => [],
  fmServeAvailable: async () => [],
}));

const { closeAppContext, createApp } = await import("../../src/server/app.js");

function makeApp(contextCacheDir: string) {
  const inference = {
    contextSize: 4096,
    tokenCountForPrompt: async (text: string) => text.length,
    openSession: () => {
      throw new Error("SDK session must not open for virtualize requests");
    },
  } as unknown as InferenceService;
  return createApp({
    inference,
    contextCacheDir,
    contextWindow: 32768,
    contextOutputReserve: 512,
    contextMaxRecentTurns: 1,
  });
}

const ALPHA_HISTORY = [
  { role: "user", content: "Store the warehouse code WH-4417 for later." },
  { role: "assistant", content: "Recorded the warehouse code." },
  { role: "user", content: "Unrelated filler about pallets and manifests. ".repeat(20) },
  { role: "assistant", content: "Acknowledged filler." },
  { role: "user", content: "What warehouse code did I give you?" },
];

async function complete(
  app: ReturnType<typeof createApp>,
  sessionId: string,
  messages: typeof ALPHA_HISTORY,
) {
  return app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-session-id": sessionId },
    body: JSON.stringify({
      model: "system",
      messages,
      x_context_strategy: "virtualize",
    }),
  });
}

test("two apps sharing a cache cannot recall each other's session artifacts", async () => {
  const contextCacheDir = mkdtempSync(join(tmpdir(), "fm-server-session-http-"));
  const appA = makeApp(contextCacheDir);
  const appB = makeApp(contextCacheDir);
  try {
    respondCalls.length = 0;
    const first = await complete(appA, "alpha", ALPHA_HISTORY);
    expect(first.status).toBe(200);
    const alphaPayload = `${respondCalls[0]?.instructions ?? ""}\n${respondCalls[0]?.prompt ?? ""}`;
    expect(alphaPayload).toContain("WH-4417");

    respondCalls.length = 0;
    const second = await complete(appB, "beta", [
      { role: "user", content: "What warehouse code did I give you?" },
    ]);
    expect(second.status).toBe(200);
    const betaPayload = `${respondCalls[0]?.instructions ?? ""}\n${respondCalls[0]?.prompt ?? ""}`;
    expect(betaPayload).not.toContain("WH-4417");
    expect(betaPayload).not.toContain("Recorded the warehouse code.");
  } finally {
    closeAppContext(appA);
    closeAppContext(appB);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
});

test("the same session id still recalls its own spilled context", async () => {
  const contextCacheDir = mkdtempSync(join(tmpdir(), "fm-server-session-recall-"));
  const app = makeApp(contextCacheDir);
  try {
    respondCalls.length = 0;
    const first = await complete(app, "alpha", ALPHA_HISTORY);
    expect(first.status).toBe(200);

    respondCalls.length = 0;
    const second = await complete(app, "alpha", [
      { role: "user", content: "What warehouse code did I give you?" },
    ]);
    expect(second.status).toBe(200);
    const payload = `${respondCalls[0]?.instructions ?? ""}\n${respondCalls[0]?.prompt ?? ""}`;
    expect(payload).toContain("WH-4417");
  } finally {
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
});
