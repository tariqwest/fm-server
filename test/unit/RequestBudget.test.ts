import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FmServeInferenceService } from "../../src/server/fm-serve/FmServeInferenceService.js";
import { type ChatApp, emptyReplyNote, postChat } from "../support/agent-eval/chat-client.js";
import { classifyFailure, describeFailure } from "../support/agent-eval/failure-record.js";
import {
  PCC_EVAL_DAILY_CAP,
  PCC_MAX_RATE_LIMIT_RETRIES,
  type RequestBudget,
  activeRefusal,
  budgetStopReason,
  dailyRefusalReason,
  describePartialRun,
  describePlan,
  effectiveCap,
  enforceBudget,
  evalLedger,
  isRateLimitError,
  pccBackoffMs,
  pccPaceMs,
  readPccPace,
  writePccPace,
  pccPacingEnabled,
  planRequests,
  requestCap,
  selectEvals,
  standInPlanEnv,
  stretchRemaining,
} from "../support/agent-eval/request-budget.js";
import { runAgentScenario } from "../support/agent-eval/runner.js";
import { scenarioById } from "../support/agent-eval/scenarios.js";
import { type FakeFmServe, startFakeFmServe } from "../support/fake-fm-serve.js";
import {
  describeUsage,
  readPccUsage,
  recordPccUsage,
  summarizeByDevice,
  summarizeUsage,
} from "../support/pcc-stand-in/pcc-usage.js";
import { APPROVED_PCC_PROMPTS, PccLedger } from "../support/pcc-stand-in/recordings.js";

describe("live evaluation request plan", () => {
  test("the default pcc run spends its cap on the most informative rows first", () => {
    const selection = selectEvals("pcc", {});
    const plan = planRequests("pcc", selection, {});

    expect(selection.set).toBe("core");
    expect(selection.contextCases[0]?.id).toBe("aggregation-vendors");
    expect(selection.contextModes[0]).toBe("virtualize");
    expect(selection.agentModes[0]?.strategy).toBe("virtualize");
    expect(plan).toEqual({
      context: { expected: 9, worst: 105 },
      agent: { expected: 12, worst: 280 },
      total: { expected: 21, worst: 385 },
    });
    const cap = requestCap("pcc", {});
    // Real PCC: no hard ceiling — the stretch experiment lets Apple's quota
    // report stop it, so the per-run cap is unbounded unless overridden.
    // Stand-in runs keep the approved-budget semantics.
    expect(cap).toBe(Number.POSITIVE_INFINITY);
    expect(requestCap("pcc", standInPlanEnv())).toBe(PCC_EVAL_DAILY_CAP);
    expect(plan.total.expected).toBeLessThan(cap);
    // With 429 retries counted, a worst-case context suite can exhaust the
    // daily cap; the refusal/warning machinery covers that. The expected plan
    // still leaves the agent loop its expected requests.
    expect(cap - plan.context.expected).toBeGreaterThan(plan.agent.expected);
  });

  test("the full pcc matrix is far over the daily budget", () => {
    const plan = planRequests("pcc", selectEvals("pcc", { FM_SERVER_EVAL_SET: "full" }), {});

    expect(plan).toEqual({
      context: { expected: 70, worst: 750 },
      agent: { expected: 228, worst: 3900 },
      total: { expected: 298, worst: 4650 },
    });
    expect(plan.total.expected).toBeGreaterThan(PCC_EVAL_DAILY_CAP);
  });

  test("system runs everything, uncapped, and may retry rate limits twice", () => {
    const plan = planRequests("system", selectEvals("system", {}), {});

    expect(plan.total).toEqual({ expected: 298, worst: 930 * 3 });
    expect(requestCap("system", {})).toBe(Number.POSITIVE_INFINITY);
  });

  test("a case filter selects from either suite and rejects unknown ids", () => {
    const only = selectEvals("pcc", { FM_SERVER_EVAL_CASE: "json-triage" });
    expect(only.scenarios.map((item) => item.id)).toEqual(["json-triage"]);
    expect(only.contextCases).toEqual([]);
    expect(() => selectEvals("pcc", { FM_SERVER_EVAL_CASE: "nope" })).toThrow("nope");
  });

  test("the cap is configurable and validated", () => {
    expect(requestCap("pcc", { FM_SERVER_EVAL_MAX_REQUESTS: "25" })).toBe(25);
    expect(requestCap("system", { FM_SERVER_EVAL_MAX_REQUESTS: "25" })).toBe(25);
    for (const bad of ["0", "-1", "ten", "1.5"]) {
      expect(() => requestCap("pcc", { FM_SERVER_EVAL_MAX_REQUESTS: bad })).toThrow(bad);
    }
  });
});

describe("daily eval ledger (quota-day reset)", () => {
  const tempDir = () => mkdtempSync(join(tmpdir(), "fm-eval-ledger-"));

  test("persists across runs and resets at midnight EST", () => {
    const path = join(tempDir(), "pcc-eval-ledger.txt");
    let now = Date.parse("2026-12-31T16:58:51Z"); // 11:58:51 EST Dec 31
    const spendAll = () => {
      let sent = 0;
      while (evalLedger(path, () => now).spend()) sent += 1;
      return sent;
    };
    expect(spendAll()).toBe(PCC_EVAL_DAILY_CAP);
    // A fresh instance reads the same file: repeating the command cannot pass the budget.
    expect(evalLedger(path, () => now).remaining()).toBe(0);
    // 23:59:59 EST on Dec 31 (04:59:59Z Jan 1) is still the same quota day.
    now = Date.parse("2027-01-01T04:59:59Z");
    expect(spendAll()).toBe(0);
    // Midnight EST (05:00Z Jan 1) opens a fresh daily allowance.
    now = Date.parse("2027-01-01T05:00:00Z");
    expect(spendAll()).toBe(PCC_EVAL_DAILY_CAP);
    expect(evalLedger(path, () => now).remaining()).toBe(0);
    // No lifetime total: the next midnight EST frees it again.
    now = Date.parse("2027-01-02T05:00:00Z");
    expect(spendAll()).toBe(PCC_EVAL_DAILY_CAP);
  });

  test("creates the ledger folder on first spend and reports the next midnight EST reset", () => {
    const path = join(tempDir(), "nested", "pcc-eval-ledger.txt");
    let now = Date.parse("2026-12-31T12:00:00Z");
    const ledger = evalLedger(path, () => now);
    expect(ledger.fullDayAt().toISOString()).toBe("2027-01-01T05:00:00.000Z");
    expect(ledger.spend()).toBe(true);
    expect(readFileSync(path, "utf8").trim()).toBe(new Date(now).toISOString());
    now += 60 * 60 * 1000;
    expect(ledger.fullDayAt().toISOString()).toBe("2027-01-01T05:00:00.000Z");
  });

  test("follows Apple's reported reset when the report is fresh", () => {
    const dir = tempDir();
    const path = join(dir, "pcc-eval-ledger.txt");
    const usagePath = join(dir, "pcc-usage.jsonl");
    const reportAt = Date.parse("2026-12-31T18:15:50Z");
    const resetsAt = "2027-01-01T07:47:41Z";
    recordPccUsage(
      {
        source: "test",
        windowCount: 1,
        stretch: false,
        outcome: "reply",
        quota: { limit_reached: false, resets_at: resetsAt },
      },
      usagePath,
      () => reportAt,
    );
    let now = Date.parse("2026-12-31T19:00:00Z");
    const spendAll = () => {
      let sent = 0;
      while (evalLedger(path, () => now).spend()) sent += 1;
      return sent;
    };
    expect(spendAll()).toBe(PCC_EVAL_DAILY_CAP);
    const ledger = evalLedger(path, () => now);
    expect(ledger.quotaDay()).toMatchObject({
      source: "apple",
      start: Date.parse("2026-12-31T07:47:41Z"),
      end: Date.parse(resetsAt),
      reportedAt: reportAt,
    });
    // Midnight EST no longer opens the allowance while Apple's fresh reset is later.
    now = Date.parse("2027-01-01T05:00:00Z");
    expect(spendAll()).toBe(0);
    expect(evalLedger(path, () => now).fullDayAt().toISOString()).toBe("2027-01-01T07:47:41.000Z");
    // Apple's reported reset opens a new period; the next reset is a day later.
    now = Date.parse(resetsAt);
    expect(spendAll()).toBe(PCC_EVAL_DAILY_CAP);
    now = Date.parse("2027-01-01T08:00:00Z");
    const next = evalLedger(path, () => now);
    expect(next.quotaDay()).toMatchObject({
      source: "apple",
      start: Date.parse(resetsAt),
      end: Date.parse("2027-01-02T07:47:41Z"),
    });
    expect(next.fullDayAt().toISOString()).toBe("2027-01-02T07:47:41.000Z");
    expect(next.remaining()).toBe(0);
  });

  test("falls back to midnight EST when the Apple report is older than 24 hours", () => {
    const dir = tempDir();
    const path = join(dir, "pcc-eval-ledger.txt");
    const usagePath = join(dir, "pcc-usage.jsonl");
    recordPccUsage(
      {
        source: "test",
        windowCount: 1,
        stretch: false,
        outcome: "reply",
        quota: { limit_reached: false, resets_at: "2027-01-01T07:47:41Z" },
      },
      usagePath,
      () => Date.parse("2026-12-31T04:00:00Z"),
    );
    let now = Date.parse("2026-12-31T19:00:00Z"); // report is 15 h old: fresh
    const spendAll = () => {
      let sent = 0;
      while (evalLedger(path, () => now).spend()) sent += 1;
      return sent;
    };
    expect(spendAll()).toBe(PCC_EVAL_DAILY_CAP);
    expect(evalLedger(path, () => now).quotaDay().source).toBe("apple");
    // At 05:00Z Jan 1 the report is 25 h old: midnight EST (05:00Z) opens the day.
    now = Date.parse("2027-01-01T05:00:00Z");
    const fallback = evalLedger(path, () => now);
    expect(fallback.quotaDay()).toMatchObject({
      source: "est",
      start: Date.parse("2027-01-01T05:00:00Z"),
      end: Date.parse("2027-01-02T05:00:00Z"),
    });
    expect(fallback.fullDayAt().toISOString()).toBe("2027-01-02T05:00:00.000Z");
    expect(spendAll()).toBe(PCC_EVAL_DAILY_CAP);
  });

  test("keeps the calibration ledger's numbers and file untouched", () => {
    const dir = tempDir();
    const evalPath = join(dir, "pcc-eval-ledger.txt");
    const recordPath = join(dir, "pcc-ledger.txt");
    for (let index = 0; index < 30; index += 1) evalLedger(evalPath).spend();
    const record = new PccLedger(recordPath);
    expect(record.remaining()).toBe(APPROVED_PCC_PROMPTS.perDay);
    expect(APPROVED_PCC_PROMPTS).toEqual({ perDay: 20, total: 40 });
    for (let index = 0; index < APPROVED_PCC_PROMPTS.perDay; index += 1) {
      expect(record.spend()).toBe(true);
    }
    expect(record.spend()).toBe(false);
    expect(evalLedger(evalPath).remaining()).toBe(PCC_EVAL_DAILY_CAP - 30);
    rmSync(dir, { recursive: true, force: true });
  });

  test("refuses the run before sending when the plan cannot fit what is left", () => {
    const path = join(tempDir(), "pcc-eval-ledger.txt");
    const ledger = evalLedger(path);
    for (let index = 0; index < 85; index += 1) ledger.spend();
    expect(ledger.remaining()).toBe(15);
    const plan = planRequests("pcc", selectEvals("pcc", {}), {});
    expect(plan.total.expected).toBe(21);

    const effective = effectiveCap("pcc", ledger, standInPlanEnv());
    expect(effective).toBe(15);
    const reason = dailyRefusalReason(plan, effective, ledger, standInPlanEnv());
    expect(reason).toContain("needs about 21 requests");
    expect(reason).toContain("only 15");
    expect(reason).toContain(ledger.fullDayAt().toISOString());
    // The refusal happens before anything is sent: nothing new is on file.
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(85);

    const printed = describePlan("pcc", selectEvals("pcc", {}), plan, 100, ledger, standInPlanEnv());
    expect(printed).toContain("Per-run cap     100 requests");
    expect(printed).toContain("Left today      15 of 100 per day (resets midnight EST)");
    expect(printed).toContain("Effective limit 15 requests = min(per-run cap, left today)");
    expect(printed).toContain("REFUSED before sending");
    expect(printed).toContain(ledger.fullDayAt().toISOString());
  });

  test("an exhausted budget refuses with the reset estimate and sends nothing", () => {
    const path = join(tempDir(), "pcc-eval-ledger.txt");
    const ledger = evalLedger(path);
    while (ledger.spend());
    const plan = planRequests("pcc", selectEvals("pcc", {}), {});
    expect(effectiveCap("pcc", ledger, standInPlanEnv())).toBe(0);
    const reason = dailyRefusalReason(plan, 0, ledger, standInPlanEnv());
    expect(reason).toContain("used up");
    expect(reason).toContain(ledger.fullDayAt().toISOString());
    expect(
      dailyRefusalReason({ ...plan, total: { expected: 0, worst: 0 } }, 0, ledger, standInPlanEnv()),
    ).toContain("used up");
  });

  test("a plan that fits starts, and warns when only the worst case would not", () => {
    const path = join(tempDir(), "pcc-eval-ledger.txt");
    const ledger = evalLedger(path);
    for (let index = 0; index < 40; index += 1) ledger.spend();
    const selection = selectEvals("pcc", {});
    const plan = planRequests("pcc", selection, {});
    expect(dailyRefusalReason(plan, effectiveCap("pcc", ledger, standInPlanEnv()), ledger, standInPlanEnv())).toBeUndefined();
    const printed = describePlan("pcc", selection, plan, 100, ledger, standInPlanEnv());
    expect(printed).toContain("Left today      60 of 100");
    expect(printed).toContain("Effective limit 60 requests");
    expect(printed).toContain("The last rows may not run if the worst case is reached.");
    expect(printed).not.toContain("REFUSED");
  });

  test("the override is clamped to the remaining daily allowance", () => {
    const path = join(tempDir(), "pcc-eval-ledger.txt");
    const ledger = evalLedger(path);
    for (let index = 0; index < 80; index += 1) ledger.spend();
    expect(ledger.remaining()).toBe(20);
    expect(effectiveCap("pcc", ledger, { ...standInPlanEnv(), FM_SERVER_EVAL_MAX_REQUESTS: "250" })).toBe(20);
    expect(effectiveCap("pcc", ledger, { ...standInPlanEnv(), FM_SERVER_EVAL_MAX_REQUESTS: "5" })).toBe(5);
    expect(effectiveCap("pcc", ledger, standInPlanEnv())).toBe(20);
    const selection = selectEvals("pcc", { FM_SERVER_EVAL_CASE: "decisive-diff-hunk" });
    const plan = planRequests("pcc", selection, {});
    expect(dailyRefusalReason(plan, effectiveCap("pcc", ledger, standInPlanEnv()), ledger, standInPlanEnv())).toBeUndefined();
  });
});

describe("memory pressure calibration wait", () => {
  test("a unit-test adapter double never waits on system memory pressure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-calm-"));
    const fakeSysctl = join(dir, "sysctl");
    writeFileSync(fakeSysctl, "#!/bin/sh\necho 2\n", { mode: 0o755 });
    const previousPath = process.env.PATH;
    process.env.PATH = `${dir}:${previousPath ?? ""}`;
    try {
      let reached = 0;
      const adapter = {
        respond: async () => {
          reached += 1;
          return { content: "ok", usage: { promptTokens: 1 } };
        },
      } as unknown as Pick<typeof FmServeInferenceService, "respond" | "stream">;
      const budget: RequestBudget = { model: "pcc", cap: 2, sent: 0, refused: false, calls: [] };
      const restore = enforceBudget(budget, adapter);
      await adapter.respond("p", undefined, "pcc");
      expect(reached).toBe(1);
      restore();
    } finally {
      process.env.PATH = previousPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an explicit calm gate is injectable", async () => {
    let waits = 0;
    const adapter = {
      respond: async () => ({ content: "ok", usage: { promptTokens: 1 } }),
    } as unknown as Pick<typeof FmServeInferenceService, "respond" | "stream">;
    const budget: RequestBudget = { model: "pcc", cap: 2, sent: 0, refused: false, calls: [] };
    const restore = enforceBudget(budget, adapter, {
      calm: async () => {
        waits += 1;
      },
    });
    await adapter.respond("p", undefined, "pcc");
    expect(waits).toBe(1);
    restore();
  });
});

describe("live evaluation request cap", () => {
  test("counts buffered and streamed calls and sends nothing past the cap", async () => {
    let reached = 0;
    const respond = async () => {
      reached += 1;
      return { content: "ok", usage: { promptTokens: 5 } };
    };
    const adapter = {
      respond,
      async *stream() {
        reached += 1;
        yield { kind: "delta", text: "o" };
        yield { kind: "delta", text: "k" };
        yield { kind: "done", usage: { promptTokens: 6 } };
      },
    } as unknown as Pick<typeof FmServeInferenceService, "respond" | "stream">;
    const budget: RequestBudget = { model: "pcc", cap: 2, sent: 0, refused: false, calls: [] };
    const drain = async () => {
      for await (const _ of adapter.stream("p", undefined, "pcc")) {
        // Drain the stream.
      }
    };

    const restore = enforceBudget(budget, adapter);
    await adapter.respond("p", undefined, "pcc");
    expect(budgetStopReason(budget)).toBeUndefined();
    await drain();
    expect(budgetStopReason(budget)).toContain("2-request cap");
    expect(budget.refused).toBe(false);

    await expect(adapter.respond("p", undefined, "pcc")).rejects.toThrow("cap of 2 reached");
    await expect(drain()).rejects.toThrow("cap of 2 reached");
    expect(budget.refused).toBe(true);
    expect({ reached, sent: budget.sent }).toEqual({ reached: 2, sent: 2 });

    expect(budget.calls).toEqual([
      { model: "pcc", prompt: "p", reply: "ok", promptTokens: 5, estimatedTokens: 1 },
      { model: "pcc", prompt: "p", reply: "ok", promptTokens: 6, estimatedTokens: 1 },
    ]);

    restore();
    expect(adapter.respond as unknown).toBe(respond);
  });

  test("counts every pcc request in the ledger, failures included, and refuses past it", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "fm-eval-ledger-")), "pcc-eval-ledger.txt");
    const ledger = evalLedger(path);
    for (let index = 0; index < PCC_EVAL_DAILY_CAP - 1; index += 1) ledger.spend();
    let reached = 0;
    const respond = async () => {
      reached += 1;
      throw new Error("quota reached");
    };
    const adapter = {
      respond,
      async *stream() {
        reached += 1;
        yield { kind: "done", usage: { promptTokens: 6 } };
      },
    } as unknown as Pick<typeof FmServeInferenceService, "respond" | "stream">;
    const budget: RequestBudget = {
      model: "pcc",
      cap: 100,
      sent: 0,
      refused: false,
      calls: [],
      ledger,
    };
    const restore = enforceBudget(budget, adapter);

    // The failed request still counts: PCC's own counting of failures is unknown.
    await expect(adapter.respond("p", undefined, "pcc")).rejects.toThrow("quota reached");
    expect(ledger.remaining()).toBe(0);
    expect(budget.sent).toBe(1);

    await expect(adapter.respond("p", undefined, "pcc")).rejects.toThrow(
      "daily ledger of 100 requests per day (resets midnight EST) is used up; request not sent",
    );
    await expect(
      (async () => {
        for await (const _ of adapter.stream("p", undefined, "pcc")) {
          // Drain the stream.
        }
      })(),
    ).rejects.toThrow("request not sent");
    expect(reached).toBe(1);
    expect(budget.refused).toBe(true);
    expect(budgetStopReason(budget)).toContain("daily eval ledger");
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(PCC_EVAL_DAILY_CAP);
    restore();
  });

  test("system requests stay uncounted even when a ledger is attached", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "fm-eval-ledger-")), "pcc-eval-ledger.txt");
    const ledger = evalLedger(path);
    let reached = 0;
    const respond = async () => {
      reached += 1;
      return { content: "ok", usage: { promptTokens: 5 } };
    };
    const adapter = { respond } as unknown as typeof FmServeInferenceService;
    const budget: RequestBudget = {
      model: "system",
      cap: 9,
      sent: 0,
      refused: false,
      calls: [],
      ledger,
    };
    const restore = enforceBudget(budget, adapter);
    await adapter.respond("p", undefined, "system");
    await adapter.respond("p", undefined, "system");
    expect(reached).toBe(2);
    expect(ledger.remaining()).toBe(PCC_EVAL_DAILY_CAP);
    expect(ledger.used).toBe(0);
    restore();
  });
});

test("a system run refuses a pcc request before it is sent", async () => {
  let reached = 0;
  const respond = async () => {
    reached += 1;
    return { content: "ok", usage: { promptTokens: 5 } };
  };
  const adapter = { respond } as unknown as typeof FmServeInferenceService;
  const budget: RequestBudget = { model: "system", cap: 9, sent: 0, refused: false, calls: [] };
  enforceBudget(budget, adapter);

  await expect(adapter.respond("p", undefined, "pcc")).rejects.toThrow("tried to reach pcc");
  expect({ reached, sent: budget.sent }).toEqual({ reached: 0, sent: 0 });
  await adapter.respond("p", undefined, "system");
  expect({ reached, sent: budget.sent }).toEqual({ reached: 1, sent: 1 });
});

describe("refusals", () => {
  const refusal = "I can't help with that.";
  const choice = { index: 0, finish_reason: "content_filter" };

  test("are read from buffered and streamed replies and are not empty replies", async () => {
    const buffered = { choices: [{ ...choice, message: { content: null, refusal } }] };
    const chunks = [
      { choices: [{ index: 0, delta: { role: "assistant", refusal }, finish_reason: null }] },
      { choices: [{ ...choice, delta: {} }] },
    ];
    const wire = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
    const app = {
      request: async (_path: string, init: { body: string }) =>
        JSON.parse(init.body).stream
          ? new Response(wire, { headers: { "content-type": "text/event-stream" } })
          : Response.json(buffered),
    } as unknown as ChatApp;

    for (const stream of [false, true]) {
      const result = await postChat(app, { model: "system", stream });
      expect(result).toMatchObject({ refusal, content: null, finishReason: "content_filter" });
      expect(result.error).toBeUndefined();
      expect(emptyReplyNote(result)).toBeUndefined();
    }
  });
});

describe("partial run report", () => {
  test("separates finished, interrupted, and unrun rows", () => {
    expect(describePartialRun("the 5-request cap was used up", ["a", "b", "c"], ["a"], "b")).toBe(
      [
        "PARTIAL RESULTS: the 5-request cap was used up. Scores cover only the finished rows.",
        "  finished (1 of 3): a",
        "  interrupted, not scored: b",
        "  not run: c",
      ].join("\n"),
    );
  });
});

describe("virtualize failure records", () => {
  const cutOff =
    '{"tool_calls": [{"id": "call_001", "type": "function", "function": {"name": "memory_search", "arguments": "{\\"query\\": \\"';
  const overflow = "The session's transcript exceeded the model's context size.";

  test("separates overflow, a cut-off tool call, an empty reply, and a wrong answer", () => {
    const rejected = "Request context exceeds the virtualized input budget (3557 tokens).";
    expect(classifyFailure([], rejected)).toBe("overflow before any model call");
    expect(classifyFailure([{ reply: "", error: overflow }], overflow)).toBe(
      "overflow in a model call",
    );
    expect(classifyFailure([{ reply: "call" }], rejected)).toBe("overflow after a reply");
    expect(classifyFailure([{ reply: cutOff }])).toBe("cut-off tool call");
    const toolCall = `${cutOff}x\\"}"}}]}`;
    expect(classifyFailure([{ reply: toolCall }])).toBe("no final answer");
    const missingBrace = toolCall.replace("}}]}", "}]}");
    expect(classifyFailure([{ reply: missingBrace }])).toBe("malformed tool call");
    expect(classifyFailure([{ reply: " " }])).toBe("empty reply");
    const empty = "fm serve returned empty response";
    expect(classifyFailure([{ reply: "", error: empty }], "not decoded")).toBe("empty reply");
    const blocked = "The request was blocked by Apple's safety guardrails. Try rephrasing.";
    expect(classifyFailure([{ reply: "", error: "Guardrail" }], blocked)).toBe("guardrail block");
    const hops = "Internal retrieval exceeded the hop limit (4). (HTTP 500)";
    expect(classifyFailure([{ reply: toolCall }], hops)).toBe("hop limit");
    const repeated = "The model kept repeating an internal retrieval instead of answering.";
    expect(classifyFailure([{ reply: toolCall }], repeated)).toBe("repeated retrieval");
    expect(classifyFailure([{ reply: "", error: "refused" }], undefined, "No.")).toBe("refusal");
    expect(classifyFailure([{ reply: "Meridian, 3" }])).toBe("wrong answer");
    expect(classifyFailure([{ reply: "", error: "socket closed" }], "socket closed")).toBe(
      "other error",
    );
  });

  test("prints the raw reply and prompt size of every call", () => {
    expect(
      describeFailure("a/virtualize", [
        { model: "system", prompt: "p", promptTokens: 2309, estimatedTokens: 1800, reply: cutOff },
      ]),
    ).toBe(
      `a/virtualize: cut-off tool call\n  call 1: prompt=2309 tokens (chars/4: 1800) reply=${JSON.stringify(cutOff)}`,
    );
  });
});

describe("agent loop request use", () => {
  const respond = spyOn(FmServeInferenceService, "respond");
  // Budgeting shells out to `fm count-tokens`; use the fake one on PATH.
  const realPath = process.env.PATH;
  let backend: FakeFmServe;
  beforeAll(() => {
    backend = startFakeFmServe();
    process.env.PATH = backend.env.PATH;
  });
  afterAll(() => {
    respond.mockRestore();
    backend.stop();
    process.env.PATH = realPath;
  });

  test("a model that answers at once costs one request per phase", async () => {
    respond.mockResolvedValue({
      content: "done",
      finishReason: "stop",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    });
    const run = async (id: string) => {
      respond.mockClear();
      const options = { model: "pcc", strategy: "compact", compression: "lite" } as const;
      const scenario = { ...scenarioById(id), grade: async () => ({ checks: [] }) };
      const result = await runAgentScenario(scenario, options);
      return { requests: respond.mock.calls.length, answers: result.answers.length };
    };

    expect(await run("decisive-diff-hunk")).toEqual({ requests: 1, answers: 1 });
    expect(await run("webfetch-spec-reversal")).toEqual({ requests: 2, answers: 2 });
  });
});

describe("pcc pacing and rate-limit backoff", () => {
  const okAdapter = (failures: number, error = () => new Error("Apple Intelligence is rate limited. Retry after a few seconds.")) => {
    let reached = 0;
    return {
      adapter: {
        respond: async () => {
          reached += 1;
          if (reached <= failures) throw error();
          return { content: "ok", usage: { promptTokens: 5 } };
        },
        async *stream() {
          reached += 1;
          if (reached <= failures) throw error();
          yield { kind: "delta", text: "ok" };
          yield { kind: "done", usage: { promptTokens: 5 } };
        },
      } as unknown as Pick<typeof FmServeInferenceService, "respond" | "stream">,
      reached: () => reached,
    };
  };
  const clock = () => {
    let t = 1_000_000;
    const sleeps: number[] = [];
    return {
      sleeps,
      now: () => t,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        t += ms;
      },
    };
  };

  test("paces real pcc sends at random 5–30 second intervals", async () => {
    const { adapter } = okAdapter(0);
    const c = clock();
    const pacePath = join(mkdtempSync(join(tmpdir(), "fm-pace-")), "pcc-pace.txt");
    const rolls = [0.2, 0.9]; // 10 s, then 27.5 s
    const budget: RequestBudget = { model: "pcc", cap: 10, sent: 0, refused: false, calls: [] };
    const restore = enforceBudget(budget, adapter, {
      pacing: true,
      sleep: c.sleep,
      now: c.now,
      pacePath,
      random: () => rolls.shift() ?? 0.5,
    });
    await adapter.respond("a", undefined, "pcc");
    await adapter.respond("b", undefined, "pcc");
    await adapter.respond("c", undefined, "pcc");
    expect(c.sleeps).toEqual([10_000, 27_500]);
    expect(budget.sent).toBe(3);
    restore();
  });

  test("the random pace is always between 5 and 30 seconds", () => {
    expect(pccPaceMs(() => 0)).toBe(5_000);
    expect(pccPaceMs(() => 0.5)).toBe(17_500);
    expect(pccPaceMs(() => 1)).toBe(30_000);
    for (let index = 0; index < 100; index += 1) {
      const delay = pccPaceMs();
      expect(delay).toBeGreaterThanOrEqual(5_000);
      expect(delay).toBeLessThanOrEqual(30_000);
    }
  });

  test("the random pace spans agents through the shared pace marker", async () => {
    const { adapter } = okAdapter(0);
    const c = clock();
    const pacePath = join(mkdtempSync(join(tmpdir(), "fm-pace-")), "pcc-pace.txt");
    // Another agent sent 4 seconds ago; this send picks a 15-second interval.
    writePccPace(c.now() - 4_000, pacePath);
    const budget: RequestBudget = { model: "pcc", cap: 10, sent: 0, refused: false, calls: [] };
    const restore = enforceBudget(budget, adapter, {
      pacing: true,
      sleep: c.sleep,
      now: c.now,
      pacePath,
      random: () => 0.4, // 15 s
    });
    await adapter.respond("a", undefined, "pcc");
    expect(c.sleeps).toEqual([11_000]);
    expect(readPccPace(pacePath)).toBe(c.now());
    restore();
  });

  test("a 429 escalates 15s, 30s, 60s, 90s and every retry is ledgered", async () => {
    const { adapter, reached } = okAdapter(4);
    const c = clock();
    const pacePath = join(mkdtempSync(join(tmpdir(), "fm-pace-")), "pcc-pace.txt");
    const budget: RequestBudget = { model: "pcc", cap: 10, sent: 0, refused: false, calls: [] };
    const restore = enforceBudget(budget, adapter, { pacing: true, sleep: c.sleep, now: c.now, pacePath });
    const result = await adapter.respond("a", undefined, "pcc");
    expect(result.content).toBe("ok");
    expect(reached()).toBe(5);
    expect(budget.sent).toBe(5);
    expect(budget.calls).toHaveLength(5);
    expect(budget.calls.slice(0, 4).every((call) => call.error !== undefined)).toBe(true);
    // First send is immediate; each retry waits its escalating 15/30/60/90 s backoff.
    expect(c.sleeps).toEqual([15_000, 30_000, 60_000, 90_000]);
    expect(budget.rateLimitStreak).toBe(0);
    restore();
  });

  test("gives up after four retries and keeps the failure recorded", async () => {
    const { adapter, reached } = okAdapter(99);
    const c = clock();
    const pacePath = join(mkdtempSync(join(tmpdir(), "fm-pace-")), "pcc-pace.txt");
    const budget: RequestBudget = { model: "pcc", cap: 20, sent: 0, refused: false, calls: [] };
    const restore = enforceBudget(budget, adapter, { pacing: true, sleep: c.sleep, now: c.now, pacePath });
    await expect(adapter.respond("a", undefined, "pcc")).rejects.toThrow("rate limited");
    expect(reached()).toBe(5);
    expect(budget.sent).toBe(5);
    expect(c.sleeps).toEqual([15_000, 30_000, 60_000, 90_000]);
    restore();
  });

  test("quota exhaustion is never backoff-retried", async () => {
    const { adapter, reached } = okAdapter(99, () => new Error("The Private Cloud Compute usage quota has been reached."));
    const c = clock();
    const pacePath = join(mkdtempSync(join(tmpdir(), "fm-pace-")), "pcc-pace.txt");
    const budget: RequestBudget = { model: "pcc", cap: 20, sent: 0, refused: false, calls: [] };
    const restore = enforceBudget(budget, adapter, { pacing: true, sleep: c.sleep, now: c.now, pacePath });
    await expect(adapter.respond("a", undefined, "pcc")).rejects.toThrow("quota");
    expect(reached()).toBe(1);
    expect(budget.sent).toBe(1);
    expect(c.sleeps).toEqual([]);
    restore();
  });

  test("streams retry a pre-text 429 but never replay emitted deltas", async () => {
    const c = clock();
    let reached = 0;
    const adapter = {
      respond: async () => ({ content: "ok", usage: { promptTokens: 5 } }),
      async *stream() {
        reached += 1;
        if (reached === 1) throw Object.assign(new Error("rate limited"), { status: 429 });
        if (reached === 2) {
          yield { kind: "delta", text: "partial" };
          throw new Error("rate limited");
        }
        yield { kind: "done", usage: { promptTokens: 5 } };
      },
    } as unknown as Pick<typeof FmServeInferenceService, "respond" | "stream">;
    const pacePath = join(mkdtempSync(join(tmpdir(), "fm-pace-")), "pcc-pace.txt");
    const budget: RequestBudget = { model: "pcc", cap: 20, sent: 0, refused: false, calls: [] };
    const restore = enforceBudget(budget, adapter, { pacing: true, sleep: c.sleep, now: c.now, pacePath });
    const drain = async () => {
      const events = [];
      for await (const event of adapter.stream("a", undefined, "pcc")) events.push(event);
      return events;
    };
    // First attempt 429s before any text: retried after the 15s backoff.
    // Second attempt emits a delta then 429s: surfaced, not replayed.
    await expect(drain()).rejects.toThrow("rate limited");
    expect(reached).toBe(2);
    expect(budget.sent).toBe(2);
    expect(c.sleeps).toEqual([15_000]);
    restore();
  });

  test("classification separates throttling from quota and other failures", () => {
    expect(isRateLimitError(Object.assign(new Error("boom"), { status: 429 }))).toBe(true);
    expect(isRateLimitError(new Error("Rate limit exceeded"))).toBe(true);
    expect(isRateLimitError(new Error("HTTP 429"))).toBe(true);
    expect(isRateLimitError(new Error("The usage quota has been reached; rate limit text too"))).toBe(false);
    expect(isRateLimitError(new Error("transcript exceeded the model's context size"))).toBe(false);
  });

  test("pacing keys off the serve socket, and the plan counts retries only for real pcc", () => {
    expect(pccPacingEnabled({})).toBe(true);
    expect(pccPacingEnabled({ FM_SERVE_ANYWHERE_SERVE_SOCK: "/tmp/stand-in/s" })).toBe(false);
    // A remote real-PCC socket (SSH bridge) is real only with the explicit flag.
    expect(
      pccPacingEnabled({
        FM_SERVE_ANYWHERE_SERVE_SOCK: "/tmp/fm-serve-remote.sock",
        FM_SERVER_PCC_REMOTE: "1",
      }),
    ).toBe(true);
    expect(standInPlanEnv({ FM_SERVER_PCC_REMOTE: "1" }).FM_SERVER_PCC_REMOTE).toBe("");
    const selection = selectEvals("pcc", {});
    const real = planRequests("pcc", selection, {});
    const standIn = planRequests("pcc", selection, standInPlanEnv());
    expect(real.total.worst).toBe(standIn.total.worst * (1 + PCC_MAX_RATE_LIMIT_RETRIES));
    expect(real.total.expected).toBe(standIn.total.expected);
    expect(pccBackoffMs(1)).toBe(15_000);
    expect(pccBackoffMs(2)).toBe(30_000);
    expect(pccBackoffMs(3)).toBe(60_000);
    expect(pccBackoffMs(4)).toBe(90_000);
    expect(pccBackoffMs(9)).toBe(90_000);
  });
});

describe("stretch past the approved budget", () => {
  const okAdapter = () => {
    let reached = 0;
    return {
      adapter: {
        respond: async () => {
          reached += 1;
          return { content: "ok", usage: { promptTokens: 5, completionTokens: 2 } };
        },
        async *stream() {
          reached += 1;
          yield { kind: "done", usage: { promptTokens: 5, completionTokens: 2 } };
        },
      } as unknown as Pick<typeof FmServeInferenceService, "respond" | "stream">,
      reached: () => reached,
    };
  };
  const setup = (spent: number) => {
    const dir = mkdtempSync(join(tmpdir(), "fm-stretch-"));
    const ledger = evalLedger(join(dir, "pcc-eval-ledger.txt"));
    for (let index = 0; index < spent; index += 1) ledger.spend();
    const usagePath = join(dir, "pcc-usage.jsonl");
    const pacePath = join(dir, "pcc-pace.txt");
    return { dir, ledger, usagePath, pacePath };
  };

  test("keeps sending past 100, marks stretch, and logs usage with the window count", async () => {
    const { ledger, usagePath, pacePath } = setup(100);
    const { adapter } = okAdapter();
    const budget: RequestBudget = { model: "pcc", cap: 140, sent: 0, refused: false, calls: [], ledger, source: "test" };
    const restore = enforceBudget(budget, adapter, {
      pacing: true, stretch: true, sleep: async () => {}, pacePath, usagePath,
      quotaProbe: async () => ({ limit_reached: false, resets_at: "2027-01-01T07:47:41Z" }),
    });
    await adapter.respond("a", undefined, "pcc");
    await adapter.respond("b", undefined, "pcc");
    expect(budget.sent).toBe(2);
    expect(budget.refused).toBe(false);
    const entries = readPccUsage(usagePath);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      source: "test", stretch: true, windowCount: 101, outcome: "reply",
      promptTokens: 5, completionTokens: 2,
      quota: { limit_reached: false },
    });
    expect(entries[1]?.windowCount).toBe(102);
    restore();
  });

  test("Apple's quota report stops stretch before sending, and the refusal blocks later runs", async () => {
    const { ledger, usagePath, pacePath } = setup(100);
    const { adapter, reached } = okAdapter();
    const budget: RequestBudget = { model: "pcc", cap: 140, sent: 0, refused: false, calls: [], ledger };
    const restore = enforceBudget(budget, adapter, {
      pacing: true, stretch: true, sleep: async () => {}, pacePath, usagePath,
      quotaProbe: async () => ({ limit_reached: true }),
    });
    await expect(adapter.respond("a", undefined, "pcc")).rejects.toThrow("quota used up");
    expect(reached()).toBe(0);
    expect(budget.quotaObserved).toBe(true);
    restore();

    // A fresh run on the same machine sees the observed refusal and waits.
    const second: RequestBudget = { model: "pcc", cap: 140, sent: 0, refused: false, calls: [], ledger };
    recordPccUsage(
      { source: "test", windowCount: 101, stretch: true, outcome: "refused", error: "quota" },
      usagePath,
    );
    const restore2 = enforceBudget(second, adapter, {
      pacing: true, stretch: true, sleep: async () => {}, pacePath, usagePath,
      quotaProbe: async () => ({ limit_reached: false }),
    });
    await expect(adapter.respond("b", undefined, "pcc")).rejects.toThrow("already refused");
    restore2();
  });

  test("a stretch send that Apple refuses is logged as the observed ceiling", async () => {
    const { ledger, usagePath, pacePath } = setup(100);
    let reached = 0;
    const adapter = {
      respond: async () => {
        reached += 1;
        throw new Error("The Private Cloud Compute usage quota has been reached.");
      },
      async *stream() { reached += 1; },
    } as unknown as Pick<typeof FmServeInferenceService, "respond" | "stream">;
    const budget: RequestBudget = { model: "pcc", cap: 140, sent: 0, refused: false, calls: [], ledger };
    const restore = enforceBudget(budget, adapter, {
      pacing: true, stretch: true, sleep: async () => {}, pacePath, usagePath,
      quotaProbe: async () => ({ limit_reached: false }),
    });
    await expect(adapter.respond("a", undefined, "pcc")).rejects.toThrow("quota");
    expect(reached).toBe(1);
    const entries = readPccUsage(usagePath);
    expect(entries[0]).toMatchObject({ stretch: true, windowCount: 101, outcome: "refused" });
    expect(budget.quotaObserved).toBe(true);
    restore();
  });

  test("there is no hard ceiling: stretch keeps going past 140 until Apple refuses", async () => {
    const { ledger, usagePath, pacePath } = setup(100);
    for (let index = 0; index < 60; index += 1) ledger.recordStretch();
    const { adapter, reached } = okAdapter();
    let limitReached = false;
    const budget: RequestBudget = { model: "pcc", cap: Infinity, sent: 0, refused: false, calls: [], ledger };
    const restore = enforceBudget(budget, adapter, {
      pacing: true, stretch: true, sleep: async () => {}, pacePath, usagePath,
      quotaProbe: async () => ({ limit_reached: limitReached, resets_at: "2027-01-01T07:47:41Z" }),
    });
    // 160 requests already in the window — past the old 140 ceiling — still sends.
    await adapter.respond("a", undefined, "pcc");
    expect(reached()).toBe(1);
    expect(budget.refused).toBe(false);
    // Then Apple's own report says the quota is used up: stop and log it.
    limitReached = true;
    await expect(adapter.respond("b", undefined, "pcc")).rejects.toThrow("quota used up");
    expect(reached()).toBe(1);
    expect(budget.quotaObserved).toBe(true);
    const refused = readPccUsage(usagePath).at(-1);
    expect(refused).toMatchObject({ outcome: "refused", quota: { limit_reached: true } });
    restore();
  });

  test("an observed refusal blocks until its reported reset, then runs resume", () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-refusal-"));
    const usagePath = join(dir, "pcc-usage.jsonl");
    const ledger = evalLedger(join(dir, "pcc-eval-ledger.txt"));
    const reset = "2027-01-01T07:47:41Z";
    recordPccUsage(
      { source: "test", windowCount: 1, stretch: true, outcome: "refused", quota: { limit_reached: true, resets_at: reset } },
      usagePath,
    );
    const beforeReset = Date.parse("2027-01-01T07:00:00Z");
    const afterReset = Date.parse("2027-01-01T08:00:00Z");
    expect(activeRefusal(usagePath, () => beforeReset)).toBeDefined();
    expect(stretchRemaining(ledger, usagePath, () => beforeReset, {})).toBe(0);
    expect(activeRefusal(usagePath, () => afterReset)).toBeUndefined();
    expect(stretchRemaining(ledger, usagePath, () => afterReset, {})).toBe(Number.POSITIVE_INFINITY);
    // Stand-ins never stretch: remaining is the approved ledger remainder.
    expect(stretchRemaining(ledger, usagePath, () => afterReset, standInPlanEnv())).toBe(100);
  });

  test("a refusal without a reported reset blocks until the next midnight EST", () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-refusal-"));
    const usagePath = join(dir, "pcc-usage.jsonl");
    recordPccUsage(
      { source: "test", windowCount: 1, stretch: true, outcome: "refused", error: "quota" },
      usagePath,
      () => Date.parse("2026-12-31T10:00:00Z"),
    );
    expect(activeRefusal(usagePath, () => Date.parse("2026-12-31T20:00:00Z"))).toBeDefined();
    expect(activeRefusal(usagePath, () => Date.parse("2027-01-01T04:59:59Z"))).toBeDefined();
    expect(activeRefusal(usagePath, () => Date.parse("2027-01-01T05:00:00Z"))).toBeUndefined();
    expect(activeRefusal(usagePath, () => Date.parse("2027-01-01T11:00:00Z"))).toBeUndefined();
  });

  test("a refusal without its own reset uses a fresh Apple report before midnight EST", () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-refusal-"));
    const usagePath = join(dir, "pcc-usage.jsonl");
    recordPccUsage(
      {
        source: "test",
        windowCount: 1,
        stretch: true,
        outcome: "reply",
        quota: { limit_reached: false, resets_at: "2027-01-01T07:47:41Z" },
      },
      usagePath,
      () => Date.parse("2026-12-31T09:50:00Z"),
    );
    recordPccUsage(
      { source: "test", windowCount: 2, stretch: true, outcome: "refused", error: "quota" },
      usagePath,
      () => Date.parse("2026-12-31T10:00:00Z"),
    );
    expect(activeRefusal(usagePath, () => Date.parse("2026-12-31T20:00:00Z"))).toBeDefined();
    // Midnight EST has passed, but Apple's fresh report says the reset is later.
    expect(activeRefusal(usagePath, () => Date.parse("2027-01-01T05:00:00Z"))).toBeDefined();
    expect(activeRefusal(usagePath, () => Date.parse("2027-01-01T07:47:41Z"))).toBeUndefined();
  });

  test("refusal blocking is per device: a local refusal does not block a remote device", () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-device-"));
    const usagePath = join(dir, "pcc-usage.jsonl");
    const reset = "2027-01-01T07:47:41Z";
    const now = () => Date.parse("2026-12-31T18:00:00Z");
    const savedDevice = process.env.PCC_DEVICE;
    delete process.env.PCC_DEVICE; // local device = no label
    try {
      // Local device refused (no device label = this host).
      recordPccUsage(
        { source: "calibration", windowCount: 19, stretch: false, outcome: "refused", quota: { limit_reached: true, resets_at: reset } },
        usagePath,
        () => Date.parse("2026-12-31T17:03:00Z"),
      );
      expect(activeRefusal(usagePath, now)).toBeDefined();
      expect(activeRefusal(usagePath, now, "homeserver")).toBeUndefined();
      // A homeserver refusal blocks only homeserver.
      recordPccUsage(
        { source: "eval", device: "homeserver", windowCount: 20, stretch: false, outcome: "refused", quota: { limit_reached: true, resets_at: reset } },
        usagePath,
        () => Date.parse("2026-12-31T17:30:00Z"),
      );
      expect(activeRefusal(usagePath, now, "homeserver")).toBeDefined();
      expect(readPccUsage(usagePath).at(-1)?.device).toBe("homeserver");
      expect(activeRefusal(usagePath, now, "another-mac")).toBeUndefined();
    } finally {
      if (savedDevice === undefined) delete process.env.PCC_DEVICE;
      else process.env.PCC_DEVICE = savedDevice;
    }
  });

  test("unit-test adapters never write the usage log even with ambient remote env flags", async () => {
    const { ledger, usagePath, pacePath } = setup(0);
    const saved = {
      sock: process.env.FM_SERVE_ANYWHERE_SERVE_SOCK,
      remote: process.env.FM_SERVER_PCC_REMOTE,
      device: process.env.PCC_DEVICE,
    };
    process.env.FM_SERVE_ANYWHERE_SERVE_SOCK = "/tmp/not-the-default-socket";
    process.env.FM_SERVER_PCC_REMOTE = "1";
    process.env.PCC_DEVICE = "homeserver";
    const adapter = {
      respond: async () => {
        throw new Error("quota reached");
      },
      async *stream() {
        throw new Error("quota reached");
      },
    } as unknown as Pick<typeof FmServeInferenceService, "respond" | "stream">;
    const budget: RequestBudget = { model: "pcc", cap: 100, sent: 0, refused: false, calls: [], ledger };
    const restore = enforceBudget(budget, adapter, { usagePath, pacePath });
    try {
      await expect(adapter.respond("p", undefined, "pcc")).rejects.toThrow("quota reached");
      expect(budget.sent).toBe(1);
      expect(readPccUsage(usagePath)).toHaveLength(0);
    } finally {
      restore();
      for (const [key, value] of [
        ["FM_SERVE_ANYWHERE_SERVE_SOCK", saved.sock],
        ["FM_SERVER_PCC_REMOTE", saved.remote],
        ["PCC_DEVICE", saved.device],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("stand-in runs never stretch: the approved budget still refuses", async () => {
    const { ledger, usagePath, pacePath } = setup(100);
    const { adapter, reached } = okAdapter();
    const budget: RequestBudget = { model: "pcc", cap: 100, sent: 0, refused: false, calls: [], ledger };
    const restore = enforceBudget(budget, adapter, { pacing: false, stretch: false, pacePath, usagePath });
    await expect(adapter.respond("a", undefined, "pcc")).rejects.toThrow("used up");
    expect(reached()).toBe(0);
    expect(readPccUsage(usagePath)).toHaveLength(0);
    restore();
  });

  test("per-device summaries keep each device's pool and bracket separate", () => {
    const now = Date.parse("2026-12-31T18:00:00Z");
    const reset = "2027-01-01T07:47:41Z";
    const entries = [
      { at: "2026-12-31T17:03:00.000Z", source: "calibration", device: undefined, windowCount: 19, stretch: false, outcome: "refused" as const, promptTokens: 612, quota: { limit_reached: true, resets_at: reset } },
      { at: "2026-12-31T16:58:53.000Z", source: "calibration", device: undefined, windowCount: 1, stretch: false, outcome: "reply" as const, promptTokens: 500, completionTokens: 10, quota: { limit_reached: false, resets_at: reset } },
      { at: "2026-12-31T17:47:02.000Z", source: "calibration", device: "homeserver", windowCount: 2, stretch: false, outcome: "reply" as const, promptTokens: 612, completionTokens: 32, quota: { limit_reached: false, resets_at: reset } },
    ];
    const by = summarizeByDevice(entries, 24, () => now);
    expect(by.map((g) => g.device)).toEqual(["homeserver", "local"]);
    const hs = by.find((g) => g.device === "homeserver")!.summary;
    expect(hs.requests).toBe(1);
    expect(hs.totalTokens).toBe(644);
    expect(hs.provenReach).toEqual({ requests: 1, totalTokens: 644 });
    expect(hs.observedCeiling).toBeUndefined();
    const local = by.find((g) => g.device === "local")!.summary;
    expect(local.requests).toBe(2);
    expect(local.observedCeiling).toEqual({ requests: 2, totalTokens: 1122 });
  });

  test("the usage summary builds the passive heuristic: quota period, reach, ceiling, tokens", () => {
    const now = Date.parse("2026-12-31T12:00:00Z");
    const at = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000).toISOString();
    const resetsAt = "2027-01-01T07:47:41Z"; // period start 2026-12-31T07:47:41Z
    const entries = [
      { at: at(30), source: "eval", windowCount: 40, stretch: false, outcome: "reply" as const, promptTokens: 500, completionTokens: 50 },
      { at: at(3), source: "eval", windowCount: 98, stretch: false, outcome: "reply" as const, promptTokens: 700, completionTokens: 100, quota: { limit_reached: false, resets_at: resetsAt } },
      { at: at(2), source: "eval", windowCount: 101, stretch: true, outcome: "reply" as const, promptTokens: 800, completionTokens: 120, quota: { limit_reached: false, resets_at: resetsAt } },
      { at: at(1), source: "calibration", windowCount: 118, stretch: true, outcome: "reply" as const, promptTokens: 900, completionTokens: 150, quota: { limit_reached: false, resets_at: resetsAt } },
      { at: at(0.5), source: "eval", windowCount: 119, stretch: true, outcome: "refused" as const, error: "quota", quota: { limit_reached: true, resets_at: resetsAt } },
    ];
    const summary = summarizeUsage(entries, 24, () => now);
    expect(summary.requests).toBe(4);
    expect(summary.stretchRequests).toBe(3);
    expect(summary.totalTokens).toBe(2770);
    expect(summary.lastHour.requests).toBe(2);
    expect(summary.quotaPeriod).toMatchObject({
      requests: 4,
      totalTokens: 2770,
      resetsAt,
      start: "2026-12-31T07:47:41.000Z",
    });
    // Replies reached 3 requests / 2770 tokens inside the period; Apple refused at 4 requests.
    expect(summary.provenReach).toEqual({ requests: 3, totalTokens: 2770 });
    expect(summary.observedCeiling).toEqual({ requests: 4, totalTokens: 2770 });
    expect(summary.refusalObservations).toHaveLength(1);
    expect(summary.refusalObservations[0]?.trailingHour.requests).toBe(2);
    expect(summary.refusalObservations[0]?.periodResetsAt).toBe(resetsAt);
    const text = describeUsage(summary);
    expect(text).toContain("Observed ceiling  Apple refused at 4 req / 2770 tok");
    expect(text).toContain("Proven reach");
  });
});
