// ============================================================================
// ChatRequestValidator.ts — Server-side validation of a decoded chat
// request. Mirrors Swift's ChatRequestValidator: parameter rejection +
// accepted-model set + last-message-role guard.
// ============================================================================

import { ModelBackend } from "../backend/ModelBackend.js";
import {
  type ImageInputFailure,
  imageInputEvent,
  imageInputMessage,
  inspectImageInput,
} from "../chat/ImageInput.js";
import type { ChatCompletionRequest } from "../openai/index.js";

export type ChatRequestValidationFailure =
  | { kind: "emptyMessages" }
  | { kind: "unsupportedParameter"; name: UnsupportedChatParameter }
  | { kind: "invalidLastRole" }
  | { kind: "imageContent" }
  | { kind: "invalidImage"; failure: ImageInputFailure }
  | { kind: "invalidParameterValue"; detail: string }
  | { kind: "invalidModel"; model: string };

export type UnsupportedChatParameter =
  | "logprobs"
  | "n"
  | "stop"
  | "presence_penalty"
  | "frequency_penalty";

export interface ChatRequestValidationOptions {
  /** Route `system` through the on-device SDK, where image input is unsupported. */
  useSdkForSystem?: boolean;
}

const REASONING_EFFORT_VALUES = new Set(["low", "medium", "high"]);

export const ChatRequestValidator = {
  /**
   * Canonical on-device model name. Kept as a single constant for downstream
   * consumers; route decisions go through `ModelBackend.fromModelName`.
   */
  validModel: "system" as const,

  /**
   * The set of model ids this server accepts on `/v1/chat/completions`.
   * Matches the entries advertised by `/v1/models` and the parsing rules in
   * `ModelBackend.fromModelName`. Comparison is case-insensitive after
   * trimming whitespace.
   */
  acceptedModelIDs: new Set<string>(["system", "pcc", "auto"]),

  validate(
    request: ChatCompletionRequest,
    options: ChatRequestValidationOptions = {},
  ): ChatRequestValidationFailure | null {
    if (request.messages.length === 0) {
      return { kind: "emptyMessages" };
    }

    const normalized = request.model.trim().toLowerCase();
    if (!ChatRequestValidator.acceptedModelIDs.has(normalized)) {
      return { kind: "invalidModel", model: request.model };
    }

    const auto = ModelBackend.isAuto(request.model);
    if (auto && request.x_route === "explicit") {
      return {
        kind: "invalidParameterValue",
        detail: "Model 'auto' cannot be combined with x_route 'explicit'. Use 'system' or 'pcc'.",
      };
    }
    if (
      (auto || request.x_route === "auto") &&
      request.x_context_strategy != null &&
      request.x_context_strategy !== "virtualize"
    ) {
      return {
        kind: "invalidParameterValue",
        detail: `Automatic routing requires x_context_strategy 'virtualize', not '${request.x_context_strategy}'.`,
      };
    }

    if (request.logprobs === true) {
      return { kind: "unsupportedParameter", name: "logprobs" };
    }
    if (request.n != null && request.n !== 1) {
      return { kind: "unsupportedParameter", name: "n" };
    }
    if (request.stop != null) {
      return { kind: "unsupportedParameter", name: "stop" };
    }
    if (request.presence_penalty != null) {
      return { kind: "unsupportedParameter", name: "presence_penalty" };
    }
    if (request.frequency_penalty != null) {
      return { kind: "unsupportedParameter", name: "frequency_penalty" };
    }

    if (
      request.reasoning_effort != null &&
      !REASONING_EFFORT_VALUES.has(request.reasoning_effort as string)
    ) {
      return {
        kind: "invalidParameterValue",
        detail: "Parameter 'reasoning_effort' must be 'low', 'medium', or 'high'.",
      };
    }

    const last = request.messages.at(-1);
    if (!last || (last.role !== "user" && last.role !== "tool")) {
      return { kind: "invalidLastRole" };
    }

    const image = inspectImageInput(request);
    if (image.failure) {
      return { kind: "invalidImage", failure: image.failure };
    }
    if (image.image !== undefined) {
      const route = ModelBackend.resolveRoute(request.model, options.useSdkForSystem);
      if (route.backend === "onDevice") {
        return { kind: "imageContent" };
      }
    }

    return null;
  },

  message(f: ChatRequestValidationFailure): string {
    switch (f.kind) {
      case "emptyMessages":
        return "'messages' must contain at least one message";
      case "unsupportedParameter":
        return unsupportedParameterMessage(f.name);
      case "invalidLastRole":
        return "Last message must have role 'user' or 'tool'";
      case "imageContent":
        return "Image content (image_url) is not supported by the on-device SDK route. Use the fm-serve backend or disable useSdkForSystem.";
      case "invalidImage":
        return imageInputMessage(f.failure);
      case "invalidParameterValue":
        return f.detail;
      case "invalidModel":
        return (
          `The model '${f.model}' does not exist. Available models: ` +
          "'system' (fm-serve by default), 'pcc' (fm-serve model), " +
          "'auto' ('system' with escalation to 'pcc')."
        );
    }
  },

  event(f: ChatRequestValidationFailure): string {
    switch (f.kind) {
      case "emptyMessages":
        return "validation failed: empty messages";
      case "unsupportedParameter":
        return `validation failed: unsupported parameter ${f.name}`;
      case "invalidLastRole":
        return "validation failed: last role != user/tool";
      case "imageContent":
        return "rejected: image content on on-device SDK route";
      case "invalidImage":
        return imageInputEvent(f.failure);
      case "invalidParameterValue":
        return `validation failed: ${f.detail}`;
      case "invalidModel":
        return `validation failed: unknown model ${f.model}`;
    }
  },
} as const;

function unsupportedParameterMessage(name: UnsupportedChatParameter): string {
  switch (name) {
    case "logprobs":
      return "Parameter 'logprobs' is not supported by Apple's on-device model.";
    case "n":
      return "Parameter 'n' is not supported by Apple's on-device model. Only n=1 is allowed.";
    case "stop":
      return "Parameter 'stop' is not supported by Apple's on-device model.";
    case "presence_penalty":
      return "Parameter 'presence_penalty' is not supported by Apple's on-device model.";
    case "frequency_penalty":
      return "Parameter 'frequency_penalty' is not supported by Apple's on-device model.";
  }
}
