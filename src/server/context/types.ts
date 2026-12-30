import type { OpenAIMessage, OpenAITool } from "../openai/index.js";

export type ContextStrategy = "none" | "compact" | "virtualize";
export type ContextCompressionMode = "off" | "lite" | "filler" | "ccr";

export interface ContextEngineConfig {
  contextWindow: number;
  outputReserve: number;
  /** Explicit cap on retained turns; unset leaves the token budget in charge. */
  maxRecentTurns?: number;
  cacheDir: string;
  maxRamMb: number;
  maxDiskMb: number;
  watermarkRatio: number;
  maxInternalHops: number;
}

export interface BlobMetadata {
  id: string;
  sessionId: string;
  bytes: number;
  createdAt: number;
  kind: string;
}

export interface PreparedContext {
  messages: OpenAIMessage[];
  tools: OpenAITool[];
  promptTokens: number;
  compactedMessages: number;
}

export interface ServerContextOptions {
  contextWindow?: number;
  contextOutputReserve?: number;
  contextMaxRecentTurns?: number;
  contextCacheDir?: string;
  contextMaxRamMb?: number;
  contextMaxDiskMb?: number;
  contextWatermarkRatio?: number;
  contextMaxInternalHops?: number;
}
