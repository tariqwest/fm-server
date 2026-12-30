// ============================================================================
// Session.ts — Per-request session wrapper. Dispatches to either the on-device
// InferenceService (javascript-apple-fm-sdk) or FmServeInferenceService (fm-serve-anywhere) based on
// the requested ModelBackend.
// ============================================================================

import type { LanguageModelSession } from "javascript-apple-fm-sdk";
import type { ModelBackend, ModelID } from "../backend/ModelBackend.js";
import { AfmError } from "../errors/AfmError.js";
import { FmServeInferenceService } from "../fm-serve/FmServeInferenceService.js";
import type {
  InferenceRespondResult,
  InferenceService,
  InferenceStreamEvent,
} from "../sdk/InferenceService.js";

export interface SessionOptions {
  temperature?: number;
  maxTokens?: number;
  seed?: number;
}

export type SessionRespondResult = InferenceRespondResult;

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

  async *stream(
    prompt: string,
    options?: SessionOptions,
    signal?: AbortSignal,
  ): AsyncGenerator<InferenceStreamEvent, void, void> {
    if (this.backend === "fmServe") {
      yield* FmServeInferenceService.stream(prompt, this.instructions, this.model, options, signal);
      return;
    }
    yield* this.inference!.stream(this.sdkSession!, prompt, options, signal);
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
