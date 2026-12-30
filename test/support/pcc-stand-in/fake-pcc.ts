// ============================================================================
// fake-pcc.ts — A pretend `fm serve` with a PCC quota, for testing calibration.
//
// It answers most calibration prompts correctly from their own answer key, so a
// report has something to show. It runs no model and reaches no network.
// ============================================================================

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CALIBRATION_PROMPTS, type CalibrationPrompt } from "./calibration-prompts.js";
import type { ChatMessage } from "./limits.js";
import type { PccCall } from "./recordings.js";
import { FM_ERRORS } from "./server.js";

export interface FakePcc {
  socket: string;
  calls: PccCall[];
  quota: { limit_reached: boolean; approaching_limit: boolean } | undefined;
  /** Fail the next call with this status and message. */
  failNext(status: number, message: string): void;
  stop(): Promise<void>;
}

const FORMATTED = {
  "json keys":
    '{"name":"Lisbon","country":"Portugal","coastal":true,"landmarks":["Belem Tower","Alfama","Castle"]}',
  "three bullets": "- Water only when the soil is dry\n- Give them enough light\n- Keep them warm",
  "lowercase pair": "a compass has a magnetic needle. the needle points north.",
};

/** A correct reply from the prompt's answer key. Code has none, so it stays wrong. */
export function answerFromKey({ expect }: CalibrationPrompt): string {
  switch (expect.kind) {
    case "tool":
      return JSON.stringify({
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: expect.name, arguments: JSON.stringify(expect.args) },
          },
        ],
      });
    case "facts":
    case "no tool":
      return expect.contains.join(", ");
    case "not found":
      return "NOT FOUND";
    case "format":
      return FORMATTED[expect.rule];
    default:
      return "This is a fake reply, not a model.";
  }
}

export function fakeAnswer(messages: ChatMessage[]): string {
  const asked = JSON.stringify(messages);
  const prompt = CALIBRATION_PROMPTS.find((item) => JSON.stringify(item.messages) === asked);
  return prompt ? answerFromKey(prompt) : "This is a fake reply, not a model.";
}

export function startFakePcc(answer: (messages: ChatMessage[]) => string = fakeAnswer): FakePcc {
  const dir = mkdtempSync(join(tmpdir(), "fake-pcc-"));
  const socket = join(dir, "s");
  const failures: Array<[status: number, message: string]> = [];
  const server = Bun.serve({
    unix: socket,
    async fetch(request) {
      if (new URL(request.url).pathname === "/health") {
        return Response.json({
          status: "ok",
          models: [{ name: "pcc", available: true, quota: fake.quota }],
        });
      }
      const call = (await request.json()) as PccCall;
      fake.calls.push(call);
      const size = call.messages.reduce((sum, item) => sum + item.content.length, 0);
      const [status, message] =
        failures.shift() ?? (size > 150_000 ? [500, FM_ERRORS.overflow] : []);
      if (status) return Response.json({ error: { message } }, { status });
      const pieces = answer(call.messages).match(/[\s\S]{1,40}/g) ?? [];
      const events = pieces.map((content) => ({ choices: [{ delta: { content } }] }));
      return new Response(
        `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const fake: FakePcc = {
    socket,
    calls: [],
    quota: { limit_reached: false, approaching_limit: false },
    failNext: (status, message) => failures.push([status, message]),
    async stop() {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return fake;
}
