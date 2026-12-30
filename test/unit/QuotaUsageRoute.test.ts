import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FmCommandRunner, FmServeQuotaClient } from "../../src/server/quota/QuotaService.js";
import type { InferenceService } from "../../src/server/sdk/InferenceService.js";

const { closeAppContext, createApp } = await import("../../src/server/app.js");
const { createQuotaUsageService } = await import("../../src/server/quota/QuotaService.js");

const dirs: string[] = [];
const apps: Array<ReturnType<typeof createApp>> = [];

function makeApp(
  options: {
    client?: Partial<FmServeQuotaClient>;
    runFm?: FmCommandRunner;
    token?: string;
  } = {},
) {
  const contextCacheDir = mkdtempSync(join(tmpdir(), "fm-server-quota-route-"));
  dirs.push(contextCacheDir);
  const inference = {
    contextSize: 4096,
    tokenCountForPrompt: async (text: string) => text.length,
    openSession: () => {
      throw new Error("inference must not open for quota requests");
    },
  } as unknown as InferenceService;
  const quotaUsage = createQuotaUsageService(
    {
      getQuotaUsage: async () => [],
      ...options.client,
    } as FmServeQuotaClient,
    options.runFm ? { runFm: options.runFm } : {},
  );
  const app = createApp({
    inference,
    contextCacheDir,
    quotaUsage,
    token: options.token,
  });
  apps.push(app);
  return app;
}

afterEach(() => {
  for (const app of apps.splice(0)) closeAppContext(app);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("GET /v1/quota-usage", () => {
  test("returns per-model quota entries in an OpenAI-style list", async () => {
    const calls: Array<string | undefined> = [];
    const app = makeApp({
      client: {
        getQuotaUsage: (async (model?: "system" | "pcc") => {
          calls.push(model);
          return [
            {
              model: "system",
              usage: "Not applicable (quota only applies to PCC)",
              status: "not-applicable",
            },
            { model: "pcc", usage: "10%", status: "available" },
          ];
        }) as unknown as FmServeQuotaClient["getQuotaUsage"],
      },
    });

    const response = await app.request("/v1/quota-usage");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      object: "list",
      data: [
        {
          object: "quota_usage",
          model: "system",
          status: "not_applicable",
          usage: "Not applicable (quota only applies to PCC)",
        },
        { object: "quota_usage", model: "pcc", status: "available", usage: "10%" },
      ],
    });
    expect(calls).toEqual([undefined]);
  });

  test("forwards a valid model filter", async () => {
    const calls: Array<string | undefined> = [];
    const app = makeApp({
      client: {
        getQuotaUsage: (async (model?: "system" | "pcc") => {
          calls.push(model);
          return [{ model: "pcc", usage: "10%", status: "available" }];
        }) as unknown as FmServeQuotaClient["getQuotaUsage"],
      },
    });

    const response = await app.request("/v1/quota-usage?model=pcc");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      object: "list",
      data: [{ object: "quota_usage", model: "pcc", status: "available", usage: "10%" }],
    });
    expect(calls).toEqual(["pcc"]);
  });

  test("derives status from usage text when the library reports no status", async () => {
    const app = makeApp({
      client: {
        getQuotaUsage: (async () => [
          { model: "pcc", usage: "unavailable (Private Cloud Compute is not available)" },
        ]) as unknown as FmServeQuotaClient["getQuotaUsage"],
      },
    });

    const response = await app.request("/v1/quota-usage");

    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual([
      {
        object: "quota_usage",
        model: "pcc",
        status: "unavailable",
        usage: "unavailable (Private Cloud Compute is not available)",
      },
    ]);
  });

  test("strips ANSI codes from usage and fallback status detection", async () => {
    const usage = "\u001b[38;2;255;107;128munavailable (PCC needs Terminal)\u001b[0m";
    const app = makeApp({
      client: {
        getQuotaUsage: (async () => [
          { model: "pcc", usage },
        ]) as unknown as FmServeQuotaClient["getQuotaUsage"],
      },
    });

    const response = await app.request("/v1/quota-usage");

    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual([
      {
        object: "quota_usage",
        model: "pcc",
        status: "unavailable",
        usage: "unavailable (PCC needs Terminal)",
      },
    ]);
  });

  test("rejects an unsupported model with an OpenAI error envelope", async () => {
    const app = makeApp();

    const response = await app.request("/v1/quota-usage?model=gpt-4");

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: {
        message: "Parameter 'model' must be 'system' or 'pcc'.",
        type: "invalid_request_error",
        param: "model",
      },
    });
  });

  test("recovers the CLI explanation when the library rejects on a non-zero exit", async () => {
    const calls: string[][] = [];
    const app = makeApp({
      client: {
        getQuotaUsage: (async () => {
          throw new Error("fm exited with code 1");
        }) as unknown as FmServeQuotaClient["getQuotaUsage"],
      },
      runFm: async (args) => {
        calls.push(args);
        return {
          stdout: [
            "System: Not applicable (quota only applies to PCC)",
            "PCC: unavailable (Private Cloud Compute is not available in this context. Please use the Terminal app.)",
            "",
          ].join("\n"),
          stderr: "",
          exitCode: 1,
        };
      },
    });

    const response = await app.request("/v1/quota-usage");

    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual([
      {
        object: "quota_usage",
        model: "system",
        status: "not_applicable",
        usage: "Not applicable (quota only applies to PCC)",
      },
      {
        object: "quota_usage",
        model: "pcc",
        status: "unavailable",
        usage:
          "unavailable (Private Cloud Compute is not available in this context. Please use the Terminal app.)",
      },
    ]);
    expect(calls).toEqual([["quota-usage"]]);
  });

  test("forwards the model filter to the CLI fallback", async () => {
    const calls: string[][] = [];
    const app = makeApp({
      client: {
        getQuotaUsage: (async () => {
          throw new Error("fm exited with code 1");
        }) as unknown as FmServeQuotaClient["getQuotaUsage"],
      },
      runFm: async (args) => {
        calls.push(args);
        return { stdout: "PCC: unavailable (quota reached)\n", stderr: "", exitCode: 1 };
      },
    });

    const response = await app.request("/v1/quota-usage?model=pcc");

    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual([
      {
        object: "quota_usage",
        model: "pcc",
        status: "unavailable",
        usage: "unavailable (quota reached)",
      },
    ]);
    expect(calls).toEqual([["quota-usage", "--model", "pcc"]]);
  });

  test("adds CLI output to the error when no quota row can be parsed", async () => {
    const app = makeApp({
      client: {
        getQuotaUsage: (async () => {
          throw new Error("fm exited with code 1");
        }) as unknown as FmServeQuotaClient["getQuotaUsage"],
      },
      runFm: async () => ({ stdout: "", stderr: "fm: no such device\n", exitCode: 1 }),
    });

    const response = await app.request("/v1/quota-usage");

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: {
        message: "Quota usage is unavailable: fm exited with code 1: fm: no such device",
        type: "server_error",
      },
    });
  });

  test("maps quota CLI failures to a 503 server error", async () => {
    const app = makeApp({
      client: {
        getQuotaUsage: (async () => {
          throw new Error("fm quota-usage failed");
        }) as unknown as FmServeQuotaClient["getQuotaUsage"],
      },
    });

    const response = await app.request("/v1/quota-usage");

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: {
        message: "Quota usage is unavailable: fm quota-usage failed",
        type: "server_error",
      },
    });
  });

  test("requires the bearer token when authentication is configured", async () => {
    const app = makeApp({ token: "secret" });

    const response = await app.request("/v1/quota-usage");

    expect(response.status).toBe(401);
    expect((await response.json()).error.type).toBe("invalid_request_error");
  });
});
