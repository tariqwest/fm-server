import { homedir } from "node:os";
import { join } from "node:path";
import type { ContextEngineConfig, ServerContextOptions } from "./types.js";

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
    maxRecentTurns: numberOption(
      options.contextMaxRecentTurns,
      "FM_SERVER_CONTEXT_MAX_RECENT_TURNS",
      4,
    ),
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
