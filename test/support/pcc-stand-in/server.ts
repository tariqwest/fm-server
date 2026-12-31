// ============================================================================
// server.ts — A stand-in for `fm serve` that answers `pcc` without PCC.
//
// fm-server reaches it through FM_SERVE_ANYWHERE_SERVE_SOCK, unmodified. `pcc`
// is answered by a substitute model, by recordings of real PCC, or, in record
// mode only, by PCC itself. `system` goes to the real `fm serve` if one runs.
//
// fm-serve-anywhere passes on an error's message and drops its status, so the
// message texts below are the part of an error that has to match `fm serve`.
// ============================================================================

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChatMessage,
  PCC_WINDOW,
  type SpendGuard,
  type TokenCounter,
  pccDelayMs,
  privateContent,
  promptSize,
} from "./limits.js";
import { type Provider, ProviderError } from "./provider.js";
import {
  type PccCall,
  type PccLedger,
  type RecordingStore,
  recordingKey,
  worthRecording,
} from "./recordings.js";
import type { Upstream } from "./upstream.js";

export type Backend =
  | { mode: "live"; provider: Provider; guard: SpendGuard }
  | { mode: "replay"; store: RecordingStore }
  | {
      mode: "record";
      store: RecordingStore;
      guard: SpendGuard;
      ledger: PccLedger;
      macosBuild: string;
    };

export interface StandInOptions {
  backend: Backend;
  /** Shown in `/health`, in `fm quota-usage`, and on every scorecard line. */
  label: string;
  /** Socket of the real `fm serve`, for `system` and for recording. */
  upstreamSocket?: string;
  /** Answer `pcc` this many times, then behave as if its quota were spent. */
  quota?: number;
  /** How spent quota shows up; both were seen on real PCC. */
  quotaStyle?: "http" | "in-stream";
  /** Turn prompts away as PCC's safety checks do. For tests; the substitute model decides nothing. */
  refuse?: (messages: ChatMessage[]) => "guardrail" | "refusal" | undefined;
  /** Take as long as PCC is estimated to. */
  pace?: boolean;
  countTokens?: TokenCounter;
  /** Real `fm` binary, used for token counts only. */
  fmBinary?: string;
}

export interface RequestRecord {
  promptTokens: number;
  completionTokens: number;
  /** Undefined when the price is unknown. */
  costUsd?: number;
  ms: number;
  outcome: "answered" | "overflow" | "quota" | "refused" | "blocked" | "failed" | "no recording";
  detail?: string;
  measured?: boolean;
  thinking?: boolean;
  cutOff?: boolean;
  /** Set when the reply had no text; `fm serve` clients report that as an error. */
  empty?: boolean;
  oddReply?: string;
  /** A tool call the host dropped from the text was put back. */
  rebuiltCall?: boolean;
  /** Set for replies from a provider; the other sources are in `servedBy`. */
  upstream?: Upstream;
  servedBy?: string;
}

export interface StandIn {
  socket: string;
  /** Points a child process at the stand-in and away from real PCC. */
  env: Record<string, string>;
  requests: RequestRecord[];
  stop(): Promise<void>;
}

/** What `fm serve` says. fm-server reads the kind of failure from this text alone. */
export const FM_ERRORS = {
  overflow: "The session's transcript exceeded the model's context size.",
  quota: "The Private Cloud Compute usage quota has been reached.",
  guardrail: "The model's safety guardrails were triggered.",
  refusal: "The model refused to answer.",
};

export function startPccStandIn(options: StandInOptions): StandIn {
  const { backend, label } = options;
  // Unix socket paths are capped near 104 bytes, so keep the names short.
  const dir = mkdtempSync(join(tmpdir(), "pcc-si-"));
  chmodSync(dir, 0o700);
  const socket = join(dir, "s");
  const requests: RequestRecord[] = [];
  const resetsAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  let pccCalls = 0;

  const quotaSpent = () => options.quota !== undefined && pccCalls >= options.quota;
  const quotaFile = join(dir, "quota");
  const writeQuota = () =>
    writeFileSync(
      quotaFile,
      `system: not applicable\npcc: ${quotaSpent() ? "unavailable, simulated quota is used up" : "available"} (${label})\n`,
    );
  writeQuota();
  const shim = join(dir, "fm");
  writeFileSync(shim, fmShim(quotaFile, options.fmBinary ?? "/usr/bin/fm"));
  chmodSync(shim, 0o755);

  /** `system` as the real `fm serve` describes it, or unavailable without one. */
  async function upstreamModel(name: string): Promise<Record<string, unknown> | undefined> {
    if (!options.upstreamSocket) return undefined;
    try {
      const response = await fetch("http://localhost/health", {
        unix: options.upstreamSocket,
        signal: AbortSignal.timeout(5_000),
      });
      const body = (await response.json()) as { models?: Array<Record<string, unknown>> };
      return body.models?.find((model) => model.name === name);
    } catch {
      return undefined;
    }
  }

  async function pccHealth(): Promise<Record<string, unknown>> {
    if (backend.mode === "record") {
      return (
        (await upstreamModel("pcc")) ?? {
          name: "pcc",
          available: false,
          reason: "Recording needs the real fm serve running in Terminal",
        }
      );
    }
    const stopped = backend.mode === "live" ? backend.guard.stopReason : undefined;
    const spent = quotaSpent();
    return {
      name: "pcc",
      available: !spent && !stopped,
      ...(spent ? { reason: FM_ERRORS.quota } : stopped ? { reason: `Stand-in: ${stopped}` } : {}),
      quota: {
        limit_reached: spent || Boolean(stopped),
        approaching_limit: false,
        resets_at: resetsAt,
      },
    };
  }

  // MARK: - Backends

  async function answerLive(
    { provider, guard }: Extract<Backend, { mode: "live" }>,
    call: PccCall,
    record: RequestRecord,
    signal: AbortSignal,
  ): Promise<Response> {
    if (quotaSpent()) {
      record.outcome = "quota";
      return options.quotaStyle === "in-stream" && call.stream
        ? eventStream([errorBody(429, "insufficient_quota", FM_ERRORS.quota)])
        : errorResponse(429, "insufficient_quota", FM_ERRORS.quota);
    }
    pccCalls += 1;
    writeQuota();

    const reason = privateContent(call.messages, provider.secret ? [provider.secret] : []);
    if (reason) {
      record.outcome = "blocked";
      record.detail = `prompt not sent: ${reason}`;
      return standInError(record.detail);
    }
    record.promptTokens = await promptSize(call.messages, options.countTokens);
    if (record.promptTokens > PCC_WINDOW) {
      record.outcome = "overflow";
      return errorResponse(500, "server_error", FM_ERRORS.overflow);
    }

    const refusal = options.refuse?.(call.messages);
    if (refusal) {
      record.outcome = "refused";
      return errorResponse(500, "server_error", FM_ERRORS[refusal]);
    }

    const started = performance.now();
    const reply = await provider.complete(call.messages, {
      promptTokens: record.promptTokens,
      maxTokens: PCC_WINDOW - record.promptTokens,
      guard,
      signal,
    });
    const { text, ...details } = reply;
    Object.assign(record, details, { outcome: "answered", empty: text.trim() === "" });
    if (options.pace) {
      const target = pccDelayMs(reply.promptTokens, reply.completionTokens);
      await Bun.sleep(Math.max(0, target - (performance.now() - started)));
    }
    return completion(text, call.stream, reply);
  }

  function answerReplay(
    { store }: Extract<Backend, { mode: "replay" }>,
    call: PccCall,
    record: RequestRecord,
  ): Response {
    const reply = store.next(call);
    if (!reply) {
      record.outcome = "no recording";
      record.detail = `no recorded PCC reply matches this prompt (${recordingKey(call).slice(0, 12)})`;
      return standInError(record.detail);
    }
    record.outcome = "answered";
    record.servedBy = `PCC recording from macOS build ${reply.macosBuild}`;
    return new Response(reply.chunks.map((chunk) => chunk.data).join(""), {
      status: reply.status,
      headers: { "content-type": reply.contentType },
    });
  }

  async function answerRecord(
    { store, guard, ledger, macosBuild }: Extract<Backend, { mode: "record" }>,
    call: PccCall,
    record: RequestRecord,
  ): Promise<Response> {
    const health = (await upstreamModel("pcc")) as
      | { available?: boolean; quota?: { limit_reached?: boolean; approaching_limit?: boolean } }
      | undefined;
    const quota = health?.quota;
    // approaching_limit is passive-experiment evidence, not a stop: only an
    // unavailable model or an exhausted quota refuses here.
    if (!health?.available || quota?.limit_reached) {
      throw new ProviderError("PCC is not available, or its quota is used up");
    }
    if (ledger.remaining() === 0) {
      guard.stopReason = "the approved number of PCC prompts was used up";
      throw new ProviderError(guard.stopReason);
    }
    const settle = guard.reserve();
    if (!settle) throw new ProviderError(guard.stopReason);
    settle(0);
    ledger.spend();

    // Not tied to the client's signal: PCC finishes a cancelled request anyway,
    // so its reply is worth keeping.
    const started = performance.now();
    const response = await fetch("http://localhost/v1/chat/completions", {
      unix: options.upstreamSocket,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(call),
      // A reused connection may be retried by `fetch` itself, unseen by the ledger.
      keepalive: false,
      signal: AbortSignal.timeout(280_000),
    });
    const chunks: Array<{ ms: number; data: string }> = [];
    const decoder = new TextDecoder();
    for await (const bytes of response.body ?? []) {
      const data = decoder.decode(bytes, { stream: true });
      if (data) chunks.push({ ms: Math.round(performance.now() - started), data });
    }
    const body = chunks.map((chunk) => chunk.data).join("");
    const contentType = response.headers.get("content-type") ?? "application/json";
    if (worthRecording(response.status, body)) {
      store.add(call, {
        recordedAt: new Date().toISOString(),
        macosBuild,
        status: response.status,
        contentType,
        chunks,
      });
      record.outcome = "answered";
    } else {
      record.detail = `PCC reply not kept (status ${response.status})`;
    }
    record.servedBy = "real PCC";
    return new Response(body, {
      status: response.status,
      headers: { "content-type": contentType },
    });
  }

  async function answerPcc(call: PccCall, signal: AbortSignal): Promise<Response> {
    const started = performance.now();
    const record: RequestRecord = {
      promptTokens: 0,
      completionTokens: 0,
      ms: 0,
      outcome: "failed",
    };
    requests.push(record);
    try {
      if (backend.mode === "live") return await answerLive(backend, call, record, signal);
      if (backend.mode === "replay") return answerReplay(backend, call, record);
      return await answerRecord(backend, call, record);
    } catch (err) {
      record.detail =
        err instanceof ProviderError ? err.message : "the stand-in could not answer this request";
      return standInError(record.detail);
    } finally {
      record.ms = Math.round(performance.now() - started);
    }
  }

  // MARK: - Routes

  const server = Bun.serve({
    unix: socket,
    idleTimeout: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (request.method === "GET" && pathname === "/health") {
        const system = (await upstreamModel("system")) ?? {
          name: "system",
          available: false,
          reason: "The stand-in found no running fm serve",
        };
        return Response.json({ status: label, models: [system, await pccHealth()] });
      }
      if (request.method === "GET" && pathname === "/v1/models") {
        return Response.json({
          object: "list",
          data: ["system", "pcc"].map((id) => ({ id, object: "model", owned_by: "Apple" })),
        });
      }
      if (request.method !== "POST" || pathname !== "/v1/chat/completions") {
        return errorResponse(404, "not_found", `Not found: ${pathname}`);
      }

      const text = await request.text();
      const call = parseCall(text);
      if (!call) return errorResponse(400, "invalid_request_error", "Invalid request body.");
      if (call.model === "pcc") return answerPcc(call, request.signal);
      if (call.model !== "system") {
        return errorResponse(
          400,
          "invalid_request_error",
          `Unknown model '${call.model}'. Available models: system, pcc.`,
        );
      }
      if (!options.upstreamSocket) return standInError("no fm serve is running for `system`");
      try {
        return await fetch("http://localhost/v1/chat/completions", {
          unix: options.upstreamSocket,
          method: "POST",
          headers: { "content-type": "application/json" },
          body: text,
          signal: request.signal,
        });
      } catch {
        return standInError("no fm serve is running for `system`");
      }
    },
  });

  return {
    socket,
    requests,
    env: {
      FM_SERVE_ANYWHERE_AUTO_SERVE: "0",
      FM_SERVE_ANYWHERE_SERVE_SOCK: socket,
      FM_SERVER_PCC_REMOTE: "",
      FM_BIN_PATH: shim,
      FM_BIN: shim,
      PATH: `${dir}:${process.env.PATH ?? ""}`,
    },
    async stop() {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Stands in for `fm` on PATH, so nothing beside the stand-in can run a model. */
function fmShim(quotaFile: string, realFm: string): string {
  return [
    "#!/bin/sh",
    'case "$1" in',
    `  count-tokens) exec '${realFm}' "$@" ;;`,
    `  quota-usage) cat '${quotaFile}' ;;`,
    '  *) echo "fm $1 is turned off while the PCC stand-in runs" >&2; exit 1 ;;',
    "esac",
    "",
  ].join("\n");
}

// MARK: - Wire format

function parseCall(text: string): PccCall | undefined {
  try {
    const body = JSON.parse(text) as {
      model?: unknown;
      messages?: unknown;
      stream?: unknown;
    };
    if (typeof body.model !== "string" || !Array.isArray(body.messages)) return undefined;
    const messages = body.messages as ChatMessage[];
    const valid = messages.every(
      (item) => typeof item?.role === "string" && typeof item.content === "string",
    );
    if (!valid || messages.length === 0) return undefined;
    // Like `fm serve`, stream unless told not to.
    return { model: body.model, messages, stream: body.stream !== false };
  } catch {
    return undefined;
  }
}

function errorBody(status: number, type: string, message: string) {
  return { error: { code: String(status), type, message } };
}

function errorResponse(status: number, type: string, message: string): Response {
  return Response.json(errorBody(status, type, message), { status });
}

/**
 * A fault of the stand-in itself. The wording avoids the phrases fm-server reads
 * as PCC's quota, rate limit, or refusal, so a provider fault never passes for one.
 */
function standInError(detail: string): Response {
  return errorResponse(500, "server_error", `PCC stand-in: ${detail}.`);
}

function eventStream(events: unknown[]): Response {
  const lines = events.map((event) => `data: ${JSON.stringify(event)}\n\n`);
  return new Response(`${lines.join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

/** `fm serve` reports `stop` even when a reply hits its output limit. */
function completion(
  text: string,
  stream: boolean,
  usage: { promptTokens: number; completionTokens: number },
): Response {
  const base = {
    id: `chatcmpl-${crypto.randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    model: "pcc",
  };
  if (!stream) {
    return Response.json({
      ...base,
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: text, refusal: null },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: usage.promptTokens,
        completion_tokens: usage.completionTokens,
        total_tokens: usage.promptTokens + usage.completionTokens,
      },
    });
  }
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
    ...base,
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  // `fm serve` sends about ten tokens at a time.
  const pieces = text.match(/[\s\S]{1,40}/gu) ?? [];
  return eventStream([
    chunk({ role: "assistant" }),
    ...pieces.map((content) => chunk({ content })),
    chunk({}, "stop"),
  ]);
}
