import { describe, expect, it, spyOn } from "bun:test";
import type { FmModel } from "fm-serve-anywhere";
import {
  type PccInferenceClient,
  PccInferenceService,
  createPccInferenceService,
} from "../../src/server/pcc/PccInferenceService.js";
import type { InferenceService } from "../../src/server/sdk/InferenceService.js";
import { Session } from "../../src/server/session/Session.js";

describe("PCC model routing", () => {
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
      }) as unknown as PccInferenceClient["respond"],
      countTokens: (async () => ({ count: 2 })) as unknown as PccInferenceClient["countTokens"],
    };
    const service = createPccInferenceService(client);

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
        options: { model: "pcc", instructions: "instructions", stream: true },
      },
    ]);
  });

  it("forwards the resolved model ID from Session to the PCC adapter", async () => {
    const respondSpy = spyOn(PccInferenceService, "respond").mockResolvedValue({
      content: "ok",
      finishReason: "stop",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    });

    try {
      const session = Session.open(
        {} as InferenceService,
        "privateCloudCompute",
        "instructions",
        "system",
      );
      await session.respond("hello", { temperature: 0.5 });

      expect(respondSpy).toHaveBeenCalledWith("hello", "instructions", "system", {
        temperature: 0.5,
      });
    } finally {
      respondSpy.mockRestore();
    }
  });
});
