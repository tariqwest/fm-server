// ============================================================================
// Session.ts — Per-request session wrapper. Dispatches to either the on-device
// InferenceService (javascript-apple-fm-sdk) or FmServeInferenceService (fm-serve-anywhere) based on
// the requested ModelBackend.
// ============================================================================

import type { LanguageModelSession } from "javascript-apple-fm-sdk";
import type { ModelBackend, ModelID } from "../backend/ModelBackend.js";
import { FinishReason } from "../chat/FinishReasonResolver.js";
import { StreamErrorResolver } from "../chat/StreamErrorResolver.js";
import { AfmError } from "../errors/AfmError.js";
import { FmServeInferenceService } from "../fm-serve/FmServeInferenceService.js";
import type {
  InferenceRespondResult,
  InferenceService,
  InferenceStreamEvent,
  InferenceUsage,
} from "../sdk/InferenceService.js";

export interface SessionOptions {
  temperature?: number;
  maxTokens?: number;
  /** Applied by fm-serve only; the on-device SDK route ignores it. */
  topP?: number;
  seed?: number;
  /** PCC-only reasoning control; fm-serve omits it for `system`. */
  reasoningEffort?: "low" | "medium" | "high";
  /** Native structured-output format for fm-serve routes. */
  responseFormat?: import("../openai/index.js").ResponseFormat;
  /** Opaque image input for fm-serve routes. */
  image?: string;
}

export type SessionRespondResult = InferenceRespondResult;

export interface CollectedReply extends InferenceRespondResult {
  /** Set when the reply was cut off because it filled the context window. */
  overflow?: AfmError;
}

export class Session {
  private constructor(
    private readonly inference: InferenceService | null,
    private readonly sdkSession: LanguageModelSession | null,
    public readonly backend: ModelBackend,
    private readonly instructions: string | undefined,
    private readonly model: ModelID,
  ) {}

  static open(
    inference: InferenceService,
    backend: ModelBackend,
    instructions?: string,
    model: ModelID = backend === "onDevice" ? "system" : "pcc",
  ): Session {
    if (backend === "fmServe") {
      // fm-serve requests don't use the javascript-apple-fm-sdk LanguageModelSession.
      // fm-serve-anywhere drives fm serve / fm CLI per-call.
      return new Session(null, null, backend, instructions, model);
    }

    try {
      const sdkSession = inference.openSession(backend, instructions);
      return new Session(inference, sdkSession, backend, instructions, model);
    } catch (err) {
      throw AfmError.classify(err);
    }
  }

  async respond(
    prompt: string,
    options?: SessionOptions,
    signal?: AbortSignal,
  ): Promise<SessionRespondResult> {
    if (signal?.aborted) {
      throw new Error("Request aborted");
    }
    if (this.backend === "fmServe") {
      return FmServeInferenceService.respond(
        prompt,
        this.instructions,
        this.model,
        options,
        signal,
      );
    }
    const result = await this.inference!.respond(this.sdkSession!, prompt, options);
    if (signal?.aborted) {
      throw new Error("Request aborted");
    }
    return result;
  }

  /**
   * Stream a reply. When it fills the context window after some text, the
   * stream ends with `finishReason: "length"` instead of throwing.
   */
  async *stream(
    prompt: string,
    options?: SessionOptions,
    signal?: AbortSignal,
  ): AsyncGenerator<InferenceStreamEvent, void, void> {
    const events =
      this.backend === "fmServe"
        ? FmServeInferenceService.stream(prompt, this.instructions, this.model, options, signal)
        : this.inference!.stream(this.sdkSession!, prompt, options, signal);
    let emitted = "";
    try {
      for await (const event of events) {
        if (event.kind === "delta") emitted += event.text;
        yield event;
      }
    } catch (err) {
      const overflow = AfmError.classify(err);
      if (StreamErrorResolver.resolve(emitted, overflow).kind === "fatal") throw err;
      yield {
        kind: "done",
        finishReason: FinishReason.openAIValue("length"),
        usage: await this.countUsage(prompt, emitted),
        overflow,
      };
    }
  }

  /** Read a whole streamed reply, which keeps the partial text a buffered call loses. */
  async collect(
    prompt: string,
    options?: SessionOptions,
    signal?: AbortSignal,
  ): Promise<CollectedReply> {
    let content = "";
    for await (const event of this.stream(prompt, options, signal)) {
      if (event.kind === "delta") content += event.text;
      else {
        const { finishReason, usage, overflow } = event;
        return { content, finishReason, usage, ...(overflow ? { overflow } : {}) };
      }
    }
    throw new Error("The reply stream ended without a result.");
  }

  private async countUsage(prompt: string, text: string): Promise<InferenceUsage> {
    if (this.backend === "fmServe") {
      return FmServeInferenceService.countUsage(prompt, this.instructions, text);
    }
    return this.inference!.countUsage(prompt, text);
  }

  async close(): Promise<void> {
    if (this.sdkSession) {
      try {
        this.sdkSession.release();
      } catch {
        // Best-effort: a failed close is non-fatal.
      }
    }
  }
}

export type StreamEvent = InferenceStreamEvent;
