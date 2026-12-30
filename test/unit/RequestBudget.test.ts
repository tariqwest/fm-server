import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { FmServeInferenceService } from "../../src/server/fm-serve/FmServeInferenceService.js";
import {
  PCC_REQUEST_CAP,
  type RequestBudget,
  budgetStopReason,
  enforceBudget,
  planRequests,
  requestCap,
  selectEvals,
} from "../support/agent-eval/request-budget.js";
import { runAgentScenario } from "../support/agent-eval/runner.js";
import { scenarioById } from "../support/agent-eval/scenarios.js";

describe("live evaluation request plan", () => {
  test("the default pcc set fits its cap even in the worst case", () => {
    const selection = selectEvals("pcc", {});
    const plan = planRequests("pcc", selection);

    expect(selection.set).toBe("core");
    expect(selection.contextCases.map((item) => item.id)).toContain("aggregation-vendors");
    expect(plan).toEqual({
      context: { expected: 9, worst: 18 },
      agent: { expected: 12, worst: 48 },
      total: { expected: 21, worst: 66 },
    });
    expect(plan.total.worst).toBeLessThanOrEqual(requestCap("pcc", {}));
  });

  test("the full pcc matrix is far over the cap", () => {
    const plan = planRequests("pcc", selectEvals("pcc", { FM_SERVER_EVAL_SET: "full" }));

    expect(plan).toEqual({
      context: { expected: 50, worst: 80 },
      agent: { expected: 228, worst: 702 },
      total: { expected: 278, worst: 782 },
    });
    expect(plan.total.expected).toBeGreaterThan(PCC_REQUEST_CAP);
  });

  test("system runs everything, uncapped, and may retry rate limits twice", () => {
    const plan = planRequests("system", selectEvals("system", {}));

    expect(plan.total).toEqual({ expected: 278, worst: 782 * 3 });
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

describe("live evaluation request cap", () => {
  test("counts buffered and streamed calls and sends nothing past the cap", async () => {
    let reached = 0;
    const respond = async () => {
      reached += 1;
      return { content: "ok" };
    };
    const adapter = {
      respond,
      async *stream() {
        reached += 1;
        yield { kind: "delta", text: "ok" };
      },
    } as unknown as Pick<typeof FmServeInferenceService, "respond" | "stream">;
    const budget: RequestBudget = { cap: 2, sent: 0 };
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

    await expect(adapter.respond("p", undefined, "pcc")).rejects.toThrow("cap of 2 reached");
    await expect(drain()).rejects.toThrow("cap of 2 reached");
    expect({ reached, sent: budget.sent }).toEqual({ reached: 2, sent: 2 });

    restore();
    expect(adapter.respond as unknown).toBe(respond);
  });
});

describe("agent loop request use", () => {
  const respond = spyOn(FmServeInferenceService, "respond");
  afterAll(() => respond.mockRestore());

  test("a model that answers at once costs one request per phase", async () => {
    respond.mockResolvedValue({
      content: "done",
      finishReason: "stop",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    });
    const run = async (id: string) => {
      respond.mockClear();
      const options = { model: "pcc", strategy: "compact", compression: "lite" } as const;
      const result = await runAgentScenario(scenarioById(id), options);
      return { requests: respond.mock.calls.length, answers: result.answers.length };
    };

    expect(await run("decisive-diff-hunk")).toEqual({ requests: 1, answers: 1 });
    expect(await run("webfetch-spec-reversal")).toEqual({ requests: 2, answers: 2 });
  });
});
