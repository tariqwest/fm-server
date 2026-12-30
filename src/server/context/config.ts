import { homedir } from "node:os";
import { join } from "node:path";
import { isNativeAvailable } from "javascript-apple-fm-sdk";
import type { ModelBackend, ModelID } from "../backend/ModelBackend.js";
import { ModelProvider } from "../sdk/ModelProvider.js";
import type { ContextEngineConfig, ServerContextOptions } from "./types.js";

/** PCC / Private Cloud Compute advertised and budgeted window. */
export const PCC_CONTEXT_WINDOW = 32768;
/** Fallback `system` window when native SDK bindings are unavailable. */
export const SYSTEM_CONTEXT_WINDOW_FALLBACK = 4096;
/** Cap for `system` on hosts whose SDK reports an 8k (or larger) window. */
export const SYSTEM_CONTEXT_WINDOW_8K = 8192;

/**
 * Turn cap for automatic routing when none is configured. That route sizes its
 * prompt for `pcc`, and the cap keeps long chats small enough to stay on
 * `system` instead of spending PCC quota.
 */
export const AUTO_ROUTE_RECENT_TURNS = 4;

export interface ModelWindowConfig {
  /** Global override. When set, it wins for every model (used by tests). */
  contextWindow?: number;
  /** In-process SDK size; used when `system` is routed on-device. */
  inference?: { contextSize: number };
  /**
   * Test seam for the native SDK size. `null` means native bindings are
   * unavailable. Omit to probe the live SDK.
   */
  nativeContextSize?: number | null;
}

let cachedNativeContextSize: number | null | undefined;

/** Read AFM 3 Core's SDK window when native bindings load. */
export function readNativeSystemContextSize(): number | undefined {
  if (cachedNativeContextSize !== undefined) {
    return cachedNativeContextSize ?? undefined;
  }
  try {
    if (!isNativeAvailable()) {
      cachedNativeContextSize = null;
      return undefined;
    }
    const provider = ModelProvider.create();
    try {
      const size = provider.contextSize;
      cachedNativeContextSize = Number.isInteger(size) && size > 0 ? size : null;
      return cachedNativeContextSize ?? undefined;
    } finally {
      provider.release();
    }
  } catch {
    cachedNativeContextSize = null;
    return undefined;
  }
}

function normalizeWindow(size: number | undefined, fallback: number): number {
  return size != null && Number.isInteger(size) && size > 0 ? size : fallback;
}

/**
 * Resolve the token window used to advertise and budget a request.
 * A global `contextWindow` override still wins, including in tests.
 * `system` is never budgeted at the 32k PCC window.
 */
export function resolveModelWindow(
  model: ModelID,
  backend: ModelBackend,
  config: ModelWindowConfig = {},
): number {
  if (config.contextWindow != null) return config.contextWindow;
  if (model === "pcc") return PCC_CONTEXT_WINDOW;
  if (backend === "onDevice") {
    return normalizeWindow(config.inference?.contextSize, SYSTEM_CONTEXT_WINDOW_FALLBACK);
  }
  const native =
    config.nativeContextSize === undefined
      ? readNativeSystemContextSize()
      : (config.nativeContextSize ?? undefined);
  const size = normalizeWindow(native, SYSTEM_CONTEXT_WINDOW_FALLBACK);
  return size >= SYSTEM_CONTEXT_WINDOW_8K ? SYSTEM_CONTEXT_WINDOW_8K : size;
}

export function getDefaultCacheDir(): string {
  return (
    process.env.FM_SERVER_CONTEXT_CACHE_DIR ??
    join(process.env.XDG_CACHE_HOME ?? join(homedir(), "Library", "Caches"), "fm-server")
  );
}

export function resolveContextConfig(options: ServerContextOptions = {}): ContextEngineConfig {
  const numberOption = (value: number | undefined, envName: string, fallback: number): number => {
    const env = process.env[envName];
    const resolved = value ?? (env ? Number(env) : fallback);
    if (!Number.isFinite(resolved) || resolved <= 0)
      throw new Error(`${envName} must be a positive number`);
    return resolved;
  };
  const cacheDir =
    options.contextCacheDir ?? process.env.FM_SERVER_CONTEXT_CACHE_DIR ?? getDefaultCacheDir();
  const config = {
    contextWindow: numberOption(options.contextWindow, "FM_SERVER_CONTEXT_WINDOW", 32768),
    outputReserve: numberOption(
      options.contextOutputReserve,
      "FM_SERVER_CONTEXT_OUTPUT_RESERVE",
      6000,
    ),
    maxRecentTurns:
      (options.contextMaxRecentTurns ?? process.env.FM_SERVER_CONTEXT_MAX_RECENT_TURNS)
        ? numberOption(
            options.contextMaxRecentTurns,
            "FM_SERVER_CONTEXT_MAX_RECENT_TURNS",
            AUTO_ROUTE_RECENT_TURNS,
          )
        : undefined,
    cacheDir,
    maxRamMb: numberOption(options.contextMaxRamMb, "FM_SERVER_CONTEXT_MAX_RAM_MB", 85),
    maxDiskMb: numberOption(options.contextMaxDiskMb, "FM_SERVER_CONTEXT_MAX_DISK_MB", 300),
    watermarkRatio: numberOption(
      options.contextWatermarkRatio,
      "FM_SERVER_CONTEXT_WATERMARK_RATIO",
      0.68,
    ),
    maxInternalHops: numberOption(
      options.contextMaxInternalHops,
      "FM_SERVER_CONTEXT_MAX_INTERNAL_HOPS",
      4,
    ),
  };
  if (config.watermarkRatio >= 1)
    throw new Error("FM_SERVER_CONTEXT_WATERMARK_RATIO must be less than 1");
  if (config.outputReserve >= config.contextWindow)
    throw new Error("Context output reserve must be smaller than the context window");
  return config;
}

/** Default agent-eval output reserve scaled to the live model window. */
export function defaultOutputReserveForWindow(contextWindow: number): number {
  if (contextWindow <= SYSTEM_CONTEXT_WINDOW_FALLBACK) return 1100;
  if (contextWindow <= SYSTEM_CONTEXT_WINDOW_8K) return 1700;
  return 6000;
}
