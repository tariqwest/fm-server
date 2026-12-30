// ============================================================================
// fake-fm-serve.ts — Stand-in for the Terminal-hosted `fm serve` daemon.
//
// It speaks the part of the wire protocol fm-serve-anywhere uses, on a private
// Unix socket, and puts an `fm` token counter on PATH. A server spawned with
// `env` runs the real launcher, HTTP stack, and library without a model.
// ============================================================================

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface FakeFmServeCall {
  model: string;
  messages: Array<{ role: string; content: string }>;
  stream: boolean;
  stream_options?: { include_usage?: boolean };
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  seed?: number;
}

export interface FakeFmServe {
  calls: FakeFmServeCall[];
  env: Record<string, string>;
  /** Make every completion fail with this message until cleared. */
  failWith(message: string | undefined): void;
  /** End every stream with a context overflow after this text until cleared. */
  overflowAfter(text: string | undefined): void;
  stop(): void;
}

/** Tokens the fake `fm count-tokens` reports for any text. */
export const FAKE_TOKEN_COUNT = 7;

/** Usage the fake reports when a stream asks for it. */
export const FAKE_USAGE = { prompt_tokens: 40, completion_tokens: 3, total_tokens: 43 };

/** Recorded from a live `system` stream; no `[DONE]` follows it. */
const OVERFLOW_EVENT = `event: error
data: {"error":{"type":"server_error","code":"500","message":"The session's transcript exceeded the model's context size."}}

`;

/** Each model answers in its own words, so a misrouted request is visible. */
export function fakeReply(model: string): string {
  return `reply from ${model}`;
}

export function startFakeFmServe(reply: (model: string) => string = fakeReply): FakeFmServe {
  // Unix socket paths are capped near 104 bytes, so keep the names short.
  const dir = mkdtempSync(join(tmpdir(), "fake-fm-"));
  const socket = join(dir, "s");
  const fm = join(dir, "fm");
  writeFileSync(fm, `#!/bin/sh\necho ${FAKE_TOKEN_COUNT}\n`);
  chmodSync(fm, 0o755);

  const calls: FakeFmServeCall[] = [];
  let failure: string | undefined;
  let cutText: string | undefined;

  const server = Bun.serve({
    unix: socket,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/health") {
        return Response.json({
          status: "ok",
          models: [
            { name: "system", available: true },
            { name: "pcc", available: true },
          ],
        });
      }
      if (pathname !== "/v1/chat/completions") return new Response(null, { status: 404 });

      const call = (await request.json()) as FakeFmServeCall;
      calls.push(call);
      if (failure) return Response.json({ error: { message: failure } }, { status: 500 });
      const text = cutText ?? reply(call.model);
      if (!call.stream) return Response.json({ choices: [{ message: { content: text } }] });
      const events = text
        .split(/(?= )/)
        .map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
      if (cutText !== undefined) {
        events.push(OVERFLOW_EVENT);
      } else {
        if (call.stream_options?.include_usage) {
          events.push(`data: ${JSON.stringify({ choices: [], usage: FAKE_USAGE })}\n\n`);
        }
        events.push("data: [DONE]\n\n");
      }
      return new Response(events.join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });

  return {
    calls,
    env: {
      FM_SERVE_ANYWHERE_AUTO_SERVE: "0",
      FM_SERVE_ANYWHERE_SERVE_SOCK: socket,
      PATH: `${dir}:${process.env.PATH ?? ""}`,
    },
    failWith(message) {
      failure = message;
    },
    overflowAfter(text) {
      cutText = text;
    },
    stop() {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
