// ============================================================================
// ImageInput.ts — Extract the single OpenAI `image_url` input from messages.
// fm-serve-anywhere forwards `image` as an opaque string, so only emptiness and
// cardinality are checked here; backend support is decided by the validator.
// ============================================================================

import type { ChatCompletionRequest } from "../openai/index.js";

export type ImageInputFailure =
  | { kind: "multiple"; count: number }
  | { kind: "nonUserMessage"; role: string }
  | { kind: "emptyUrl" };

export interface ImageInputInspection {
  image?: string;
  failure?: ImageInputFailure;
}

export function inspectImageInput(request: ChatCompletionRequest): ImageInputInspection {
  const found: Array<{ url: string; role: string }> = [];
  for (const message of request.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== "image_url") continue;
      found.push({ url: part.image_url.url, role: message.role });
    }
  }
  if (found.length > 1) return { failure: { kind: "multiple", count: found.length } };
  const entry = found[0];
  if (!entry) return {};
  if (entry.role !== "user") {
    return { failure: { kind: "nonUserMessage", role: entry.role } };
  }
  if (entry.url.trim().length === 0) return { failure: { kind: "emptyUrl" } };
  return { image: entry.url };
}

export function imageInputMessage(failure: ImageInputFailure): string {
  switch (failure.kind) {
    case "multiple":
      return `Only one image is supported per request; received ${failure.count} image_url parts.`;
    case "nonUserMessage":
      return `Image content is only supported in 'user' messages, not '${failure.role}'.`;
    case "emptyUrl":
      return "Image content requires a non-empty 'image_url.url' string.";
  }
}

export function imageInputEvent(failure: ImageInputFailure): string {
  switch (failure.kind) {
    case "multiple":
      return `validation failed: ${failure.count} image_url parts`;
    case "nonUserMessage":
      return `validation failed: image in ${failure.role} message`;
    case "emptyUrl":
      return "validation failed: empty image_url";
  }
}
