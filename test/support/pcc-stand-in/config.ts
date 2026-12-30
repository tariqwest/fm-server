// ============================================================================
// config.ts — Where the PCC stand-in keeps its files, and which provider it uses.
//
// Everything local lives in one `.stand-in/` folder in the main checkout, so
// worktrees share it and removing a worktree does not delete recordings. The
// folder ignores itself, whatever branch is checked out. It never holds an API
// key: when a provider needs one, the config names the environment variable that
// has it.
// ============================================================================

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const HOME_ENV = "PCC_STAND_IN_HOME";
export const DEFAULT_KEY_ENV = "PCC_STAND_IN_API_KEY";

export type ModelRole = "main" | "second";

type Env = Record<string, string | undefined>;

export interface StandInModel {
  /** Model ID exactly as the provider spells it. */
  id: string;
  /** US dollars per million tokens. Both are set, or neither when the price is unknown. */
  inputPerMTok?: number;
  outputPerMTok?: number;
  /** Extra request fields, such as the provider's way to turn thinking off. */
  extraBody: Record<string, unknown>;
}

export interface StandInConfig {
  baseUrl: string;
  /** Undefined when the provider needs no key. */
  apiKeyEnv?: string;
  models: { main: StandInModel; second?: StandInModel };
}

// MARK: - Local folder

export function standInHome(env: Env = process.env): string {
  const override = env[HOME_ENV]?.trim();
  if (override) return override;
  const here = dirname(fileURLToPath(import.meta.url));
  const gitDir = execFileSync(
    "git",
    ["-C", here, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8" },
  ).trim();
  return join(dirname(gitDir), ".stand-in");
}

/** Create the folder readable only by its owner and invisible to git. */
export function ensureHome(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const ignore = join(home, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
}

export function configPath(home: string): string {
  return join(home, "config.json");
}

// MARK: - Provider config

// Without this filter the reseller may use a 4-bit build. It never falls back.
const TEMPLATE_QUANTIZATIONS = ["fp16", "bf16", "fp8"];

/**
 * Tariq's local gateway, checked on 2026-12-30. It needs no key. Both models are
 * pinned to CheaperInference: the gateway's Gemma group includes a Google route that
 * thinks out loud in the answer. Prices are that reseller's catalog rates on that
 * day, rounded up; they move, and each reply reports what it really cost.
 */
const TEMPLATE = {
  baseUrl: "http://127.0.0.1:3425/v1",
  apiKeyEnv: null,
  models: {
    main: {
      id: "homeserver-ext/cheaperinf/qwen3.8-27b",
      inputPerMTok: 0.13,
      outputPerMTok: 0.78,
      extraBody: {
        reasoning: { effort: "none" },
        provider: { quantizations: TEMPLATE_QUANTIZATIONS },
      },
    },
    second: {
      id: "homeserver-ext/cheaperinf/gemma-4-31b-it",
      inputPerMTok: 0.065,
      outputPerMTok: 0.11,
      // The token list shows tool calls that the host drops; see `native-calls.ts`.
      extraBody: { logprobs: true, provider: { quantizations: TEMPLATE_QUANTIZATIONS } },
    },
  },
};

/** Write the example config. An existing one is left alone. */
export function initConfig(home: string): { path: string; created: boolean } {
  ensureHome(home);
  const path = configPath(home);
  if (existsSync(path)) return { path, created: false };
  writeFileSync(path, `${JSON.stringify(TEMPLATE, null, 2)}\n`, { mode: 0o600 });
  return { path, created: true };
}

/** Request fields the stand-in controls; a config must not replace them. */
const RESERVED_FIELDS = ["model", "messages", "stream", "max_tokens", "tools"];

export function parseConfig(raw: unknown): StandInConfig {
  const problems: string[] = [];
  const root = asRecord(raw);
  const models = asRecord(root.models);

  if (hasKeyField(raw)) {
    problems.push(
      "remove the API key: put it in the environment variable named by apiKeyEnv, never in this file",
    );
  }

  const baseUrl = typeof root.baseUrl === "string" ? root.baseUrl.trim().replace(/\/+$/, "") : "";
  if (!isAllowedUrl(baseUrl)) {
    problems.push("baseUrl must be https://, or http:// on this Mac or its local network");
  }

  const apiKeyEnv = root.apiKeyEnv ?? undefined;
  if (
    apiKeyEnv !== undefined &&
    (typeof apiKeyEnv !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(apiKeyEnv))
  ) {
    problems.push(
      `apiKeyEnv must be the NAME of an environment variable, such as ${DEFAULT_KEY_ENV}, or null`,
    );
  }

  const parseModel = (role: ModelRole): StandInModel => {
    const model = asRecord(models[role]);
    const extraBody = asRecord(model.extraBody);
    if (typeof model.id !== "string" || !model.id.trim())
      problems.push(`models.${role}.id is empty`);
    const prices = [model.inputPerMTok ?? undefined, model.outputPerMTok ?? undefined];
    const unknown = prices.every((price) => price === undefined);
    if (!unknown && !prices.every((price) => typeof price === "number" && price >= 0)) {
      problems.push(
        `models.${role} needs both prices in dollars per million tokens, or null for both`,
      );
    }
    for (const field of RESERVED_FIELDS) {
      if (field in extraBody) problems.push(`models.${role}.extraBody must not set '${field}'`);
    }
    return {
      id: String(model.id ?? "").trim(),
      inputPerMTok: prices[0] as number | undefined,
      outputPerMTok: prices[1] as number | undefined,
      extraBody,
    };
  };
  const main = parseModel("main");
  const second = models.second ? parseModel("second") : undefined;

  if (problems.length > 0) {
    throw new Error(`The stand-in config needs attention:\n  - ${problems.join("\n  - ")}`);
  }
  return { baseUrl, apiKeyEnv: apiKeyEnv as string | undefined, models: { main, second } };
}

export function loadConfig(home: string): StandInConfig {
  const path = configPath(home);
  if (!existsSync(path)) {
    throw new Error(`No stand-in config at ${path}. Create one with: bun run eval:stand-in --init`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // The parser's message can quote the file, so leave it out.
    throw new Error(`${path} is not valid JSON`);
  }
  return parseConfig(raw);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function hasKeyField(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([key, child]) =>
      (key !== "apiKeyEnv" && /^(api[-_]?key|authorization|token|secret)$/i.test(key)) ||
      hasKeyField(child),
  );
}

function isAllowedUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.username || url.password) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && isLocalHost(url.hostname);
  } catch {
    return false;
  }
}

/** This Mac, a private address, or a name only a local network resolves. */
function isLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host) === 6) return host === "::1" || /^f[cd]|^fe[89ab]/.test(host);
  if (isIP(host) === 4) {
    const [a = 0, b = 0] = host.split(".").map(Number);
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      // Carrier-grade range, which Tailscale uses for its private network.
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  return !host.includes(".") || host.endsWith(".local");
}
