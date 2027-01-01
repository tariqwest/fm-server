import { describe, expect, it, spyOn } from "bun:test";
import type { FmModel } from "fm-serve-anywhere";
import {
  type FmServeInferenceClient,
  FmServeInferenceService,
  createFmServeInferenceService,
} from "../../src/server/fm-serve/FmServeInferenceService.js";
import type { InferenceService } from "../../src/server/sdk/InferenceService.js";
import { Session } from "../../src/server/session/Session.js";

describe("fm-serve model routing", () => {
  it("forwards the requested model to fm-serve-anywhere for buffered and streaming requests", async () => {
    const calls: Array<{
      prompt: string;
      options: { model?: FmModel; instructions?: string; stream?: boolean };
    }> = [];
    const client = {
      respond: ((
        prompt: string,
        options?: { model?: FmModel; instructions?: string; stream?: boolean },
      ) => {
        calls.push({ prompt, options: options ?? {} });
        if (options?.stream) {
          return (async function* () {
            yield { text: "streamed" };
          })();
        }
        return Promise.resolve({ text: "buffered" });
      }) as unknown as FmServeInferenceClient["respond"],
      countTokens: (async () => ({ count: 2 })) as unknown as FmServeInferenceClient["countTokens"],
    };
    const service = createFmServeInferenceService(client);

    await service.respond("one", undefined, "system");
    for await (const _event of service.stream("two", "instructions", "pcc")) {
      // Drain the stream.
    }

    expect(calls).toEqual([
      {
        prompt: "one",
        options: { model: "system", instructions: undefined, stream: false },
      },
      {
        prompt: "two",
        options: {
          model: "pcc",
          instructions: "instructions",
          stream: true,
          includeUsage: true,
        },
      },
    ]);
  });

  it("sends generation options natively and prefers the reported usage", async () => {
    const usage = { promptTokens: 40, completionTokens: 8, totalTokens: 48 };
    const sent: Array<Record<string, unknown>> = [];
    let counted = 0;
    const service = createFmServeInferenceService({
      respond: ((_prompt: string, options: Record<string, unknown>) => {
        sent.push(options);
        if (!options.stream) return Promise.resolve({ text: "hi", usage, finishReason: "stop" });
        return (async function* () {
          yield { text: "hi" };
          yield { text: "", usage, finishReason: "stop" };
        })();
      }) as unknown as FmServeInferenceClient["respond"],
      countTokens: (async () => {
        counted += 1;
        return { count: 1 };
      }) as unknown as FmServeInferenceClient["countTokens"],
    });
    const options = { maxTokens: 8, temperature: 0.2, topP: 0.9, seed: 7 };
    const native = { maxCompletionTokens: 8, temperature: 0.2, topP: 0.9, seed: 7 };

    // `fm serve` says `stop` at the cap, so `length` comes from the count.
    expect(await service.respond("one", undefined, "system", options)).toEqual({
      content: "hi",
      finishReason: "length",
      usage,
    });
    const events = [];
    for await (const event of service.stream("two", undefined, "system", options)) {
      events.push(event);
    }
    expect(events).toEqual([
      { kind: "delta", text: "hi" },
      { kind: "done", finishReason: "length", usage },
    ]);
    expect(sent[0]).toMatchObject(native);
    expect(sent[1]).toMatchObject(native);
    expect(counted).toBe(0);
  });

  it("forwards reasoning effort, response format, and image for buffered and streaming requests", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const usage = { promptTokens: 2, completionTokens: 1, totalTokens: 3 };
    const service = createFmServeInferenceService({
      respond: ((_prompt: string, options: Record<string, unknown>) => {
        calls.push(options);
        if (options.stream) {
          return (async function* () {
            yield { text: "ok", usage, finishReason: "stop" };
          })();
        }
        return Promise.resolve({ text: "ok", usage, finishReason: "stop" });
      }) as unknown as FmServeInferenceClient["respond"],
      countTokens: (async () => ({ count: 1 })) as unknown as FmServeInferenceClient["countTokens"],
    });
    const options = {
      maxTokens: 9,
      reasoningEffort: "high" as const,
      responseFormat: {
        type: "json_schema" as const,
        json_schema: { name: "answer", schema: { type: "object" } },
      },
      image: "data:image/png;base64,AA==",
    } as Parameters<typeof service.respond>[3];

    await service.respond("buffered", undefined, "pcc", options);
    for await (const _event of service.stream("streamed", undefined, "pcc", options)) {
      // Drain the stream.
    }

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call).toMatchObject({
        maxCompletionTokens: 9,
        reasoningEffort: "high",
        responseFormat: options?.responseFormat,
        image: "data:image/png;base64,AA==",
      });
    }

    calls.length = 0;
    await service.respond("system", undefined, "system", options);
    expect(calls[0]).not.toHaveProperty("reasoningEffort");
    expect(calls[0]).toMatchObject({
      responseFormat: options?.responseFormat,
      image: "data:image/png;base64,AA==",
    });
  });

  it("omits text response_format and normalizes json_schema for fm-serve-anywhere", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const service = createFmServeInferenceService({
      respond: ((_prompt: string, options: Record<string, unknown>) => {
        calls.push(options);
        return Promise.resolve({
          text: "ok",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        });
      }) as unknown as FmServeInferenceClient["respond"],
      countTokens: (async () => ({ count: 1 })) as unknown as FmServeInferenceClient["countTokens"],
    });
    const optionsWith = (responseFormat: Parameters<typeof service.respond>[3]) =>
      service.respond("hello", undefined, "pcc", responseFormat);

    await optionsWith({ responseFormat: { type: "text" } });
    expect(calls[0]).not.toHaveProperty("responseFormat");

    await optionsWith({ responseFormat: { type: "json_object" } });
    expect(calls[1]?.responseFormat).toEqual({ type: "json_object" });

    await optionsWith({
      responseFormat: { type: "json_schema", json_schema: { name: "answer" } },
    });
    expect(calls[2]?.responseFormat).toEqual({
      type: "json_schema",
      json_schema: { name: "answer", schema: {} },
    });
  });

  it("ends an on-device stream with length when it overflows after some text", async () => {
    const usage = { promptTokens: 3, completionTokens: 1, totalTokens: 4 };
    const open = (text: string) =>
      Session.open(
        {
          openSession: () => ({ release() {} }),
          async *stream() {
            if (text) yield { kind: "delta", text };
            throw { kind: "contextOverflow" };
          },
          countUsage: async () => usage,
        } as unknown as InferenceService,
        "onDevice",
      );

    expect(await open("partial").collect("hello")).toEqual({
      content: "partial",
      finishReason: "length",
      usage,
      overflow: { kind: "contextOverflow" },
    });
    await expect(open("").collect("hello")).rejects.toEqual({ kind: "contextOverflow" });
  });

  it("forwards the resolved model ID from Session to the fm-serve adapter", async () => {
    const respondSpy = spyOn(FmServeInferenceService, "respond").mockResolvedValue({
      content: "ok",
      finishReason: "stop",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    });

    try {
      const session = Session.open({} as InferenceService, "fmServe", "instructions", "system");
      await session.respond("hello", { temperature: 0.5 });

      expect(respondSpy).toHaveBeenCalledWith(
        "hello",
        "instructions",
        "system",
        {
          temperature: 0.5,
        },
        undefined,
      );
    } finally {
      respondSpy.mockRestore();
    }
  });
});
