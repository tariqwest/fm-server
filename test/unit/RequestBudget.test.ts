import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { FmServeInferenceService } from "../../src/server/fm-serve/FmServeInferenceService.js";
import { classifyFailure, describeFailure } from "../support/agent-eval/failure-record.js";
import {
  PCC_REQUEST_CAP,
  type RequestBudget,
  budgetStopReason,
  describePartialRun,
  enforceBudget,
  planRequests,
  requestCap,
  selectEvals,
} from "../support/agent-eval/request-budget.js";
import { runAgentScenario } from "../support/agent-eval/runner.js";
import { scenarioById } from "../support/agent-eval/scenarios.js";
import { type FakeFmServe, startFakeFmServe } from "../support/fake-fm-serve.js";

describe("live evaluation request plan", () => {
  test("the default pcc run spends its cap on the most informative rows first", () => {
    const selection = selectEvals("pcc", {});
    const plan = planRequests("pcc", selection);

    expect(selection.set).toBe("core");
    expect(selection.contextCases[0]?.id).toBe("aggregation-vendors");
    expect(selection.contextModes[0]).toBe("virtualize");
    expect(selection.agentModes[0]?.strategy).toBe("virtualize");
    expect(plan).toEqual({
      context: { expected: 9, worst: 18 },
      agent: { expected: 12, worst: 48 },
      total: { expected: 21, worst: 66 },
    });
    const cap = requestCap("pcc", {});
    expect(cap).toBe(40);
    expect(plan.total.expected).toBeLessThan(cap);
    // Even a worst-case context suite leaves the agent loop half of the cap.
    expect(cap - plan.context.worst).toBeGreaterThanOrEqual(cap / 2);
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
    const budget: RequestBudget = { cap: 2, sent: 0, refused: false, calls: [] };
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
      { reply: "ok", promptTokens: 5, estimatedTokens: 1 },
      { reply: "ok", promptTokens: 6, estimatedTokens: 1 },
    ]);

    restore();
    expect(adapter.respond as unknown).toBe(respond);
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
    expect(classifyFailure([{ reply: "Meridian, 3" }])).toBe("wrong answer");
    expect(classifyFailure([{ reply: "", error: "socket closed" }], "socket closed")).toBe(
      "other error",
    );
  });

  test("prints the raw reply and prompt size of every call", () => {
    expect(
      describeFailure("a/virtualize", [
        { promptTokens: 2309, estimatedTokens: 1800, reply: cutOff },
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
