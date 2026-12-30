// ============================================================================
// fake-provider.ts — An OpenAI-compatible endpoint on this Mac with no model.
//
// It lets the stand-in be tested, and a run be sized, without a key or a cost.
// ============================================================================

import type { ChatMessage } from "./limits.js";

export interface FakeProviderCall {
  headers: Record<string, string>;
  body: Record<string, unknown> & { messages: ChatMessage[] };
}

export interface FakeProvider {
  baseUrl: string;
  calls: FakeProviderCall[];
  /** Answer the next calls with these responses before replying normally again. */
  failNext(...responses: Array<() => Response>): void;
  stop(): Promise<void>;
}

export const FAKE_REPLY = "This is a fake provider reply, not a model.";

export function startFakeProvider(
  reply: (messages: ChatMessage[], index: number) => string = () => FAKE_REPLY,
): FakeProvider {
  const calls: FakeProviderCall[] = [];
  const failures: Array<() => Response> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const body = (await request.json()) as FakeProviderCall["body"];
      calls.push({ headers: Object.fromEntries(request.headers), body });
      const failure = failures.shift();
      if (failure) return failure();
      const content = reply(body.messages, calls.length - 1);
      const bytes = body.messages.reduce((sum, item) => sum + Buffer.byteLength(item.content), 0);
      return Response.json({
        model: body.model,
        choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: Math.ceil(bytes / 4),
          completion_tokens: Math.ceil(content.length / 4),
        },
      });
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    calls,
    failNext: (...responses) => failures.push(...responses),
    stop: () => server.stop(true),
  };
}
