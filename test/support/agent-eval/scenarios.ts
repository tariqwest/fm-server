// ============================================================================
// scenarios.ts — Live agent scenarios plus their behavioral graders.
//
// A scenario owns a seeded workspace, the tools it exposes, and a grader that
// runs the agent's *code* rather than pattern-matching its prose. Graders are
// written to a temporary directory outside the workspace so the agent cannot
// edit them.
// ============================================================================

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  BUILD_LOG_DIAGNOSTIC,
  DIFF_DECISIVE_DELETION,
  DIFF_TARGET,
  INCIDENT_JOIN_COUNT,
  INCIDENT_PAGE_BASE,
  OUTLIER_ID,
  RARE_ERROR_ID,
  RETRY_SPEC_HEADER_FACT,
  RETRY_SPEC_URL,
  TRACE_JOIN_ID,
  buildLog,
  incidentPages,
  noisyDiff,
  retrySpec,
} from "./fixtures.js";

const execFileAsync = promisify(execFile);

// MARK: - Types

export type EvalStrategy = "none" | "compact" | "virtualize";
export type EvalCompression = "off" | "lite" | "filler" | "ccr";

export interface GradeCheck {
  id: string;
  passed: boolean;
  detail: string;
  /** Set when the miss is a documented pipeline limitation, not a regression. */
  knownGap?: string;
}

export interface GradeReport {
  checks: GradeCheck[];
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GradeContext {
  workspaceDir: string;
  /** Every final answer the agent produced, oldest first. */
  answers: string[];
  runCommand: (command: string) => Promise<CommandResult>;
  /** URLs the agent fetched through the fixture `web_fetch` tool, in order. */
  webFetches: string[];
}

export interface AgentScenario {
  id: string;
  title: string;
  purpose: string;
  systemPrompt: string;
  task: string;
  /** Optional second instruction that must be honoured after the first answer. */
  followUp?: string;
  /** Seeded files, keyed by workspace-relative path. */
  files: Record<string, string>;
  webFixtures?: Record<string, string>;
  /** Exact commands the `bash` tool accepts. */
  allowedCommands: string[];
  maxSteps: number;
  /** Model turns an efficient run needs, follow-up included; used to plan quota. */
  expectedSteps: number;
  /** Padding turns inserted before the task to create real window pressure. */
  pressureTurns: number;
  grade: (context: GradeContext) => Promise<GradeReport>;
}

// MARK: - Grader plumbing

/**
 * Run a Bun script in a temp directory outside the workspace. The script
 * imports workspace modules by absolute path and prints `{ "checks": [...] }`.
 */
async function runGradeScript(script: string): Promise<GradeCheck[]> {
  const dir = await mkdtemp(join(tmpdir(), "fm-agent-grade-"));
  const file = join(dir, "grade.ts");
  await writeFile(file, script, "utf8");
  try {
    const { stdout } = await execFileAsync("bun", [file], {
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { PATH: process.env.PATH ?? "", NO_COLOR: "1" },
    });
    const last = stdout.trim().split("\n").at(-1) ?? "{}";
    const parsed = JSON.parse(last) as { checks?: GradeCheck[] };
    return parsed.checks ?? [{ id: "grader", passed: false, detail: "grader emitted no checks" }];
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const detail = (e.stderr || e.stdout || e.message || "unknown error").slice(0, 600);
    return [{ id: "grader", passed: false, detail: `grader crashed: ${detail}` }];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const GRADER_PRELUDE = [
  "const checks = [];",
  "const record = (id, passed, detail, knownGap) =>",
  "  checks.push(knownGap ? { id, passed, detail, knownGap } : { id, passed, detail });",
  "const guard = (id, knownGap, fn) => {",
  "  try {",
  "    const detail = fn();",
  "    record(id, true, String(detail ?? 'ok'), knownGap);",
  "  } catch (err) {",
  "    record(id, false, err instanceof Error ? err.message : String(err), knownGap);",
  "  }",
  "};",
  "const assert = (condition, message) => {",
  "  if (!condition) throw new Error(message);",
  "};",
  "const load = async (path, id) => {",
  "  try {",
  "    return await import(path);",
  "  } catch (err) {",
  "    record(id, false, err instanceof Error ? err.message : String(err));",
  "    return null;",
  "  }",
  "};",
].join("\n");

const GRADER_EPILOGUE = "console.log(JSON.stringify({ checks }));";

function quoted(value: string): string {
  return JSON.stringify(value);
}

function workspaceModule(workspaceDir: string, relative: string): string {
  return quoted(join(workspaceDir, relative));
}

// MARK: - Scenario: buried build diagnostic

const PARSER_SOURCE = `export interface ServerConfig {
  host: string;
  port: number;
}

export const DEFAULT_PORT = 8080;

export function normalizePort(raw: string): number {
  const port = Number.parseInt(raw, 10);
  if (Number.isNaN(port)) throw new Error(\`invalid port: \${raw}\`);
  return port;
}

export function parseConfig(line: string): ServerConfig {
  const [host, port] = line.split(":");
  return { host, port: normalizePort(port) };
}
`;

const PARSER_TEST = `import { expect, test } from "bun:test";
import { parseConfig } from "../src/core/parser.js";

test("reads an explicit port", () => {
  expect(parseConfig("localhost:9090")).toEqual({ host: "localhost", port: 9090 });
});

test("defaults to 8080 when the port is omitted", () => {
  expect(parseConfig("db.internal")).toEqual({ host: "db.internal", port: 8080 });
});

test("rejects a missing host", () => {
  expect(() => parseConfig(":8080")).toThrow(/malformed config/);
});

test("rejects an empty line", () => {
  expect(() => parseConfig("")).toThrow(/malformed config/);
});
`;

function buildPatchGrader(workspaceDir: string): string {
  return `${GRADER_PRELUDE}
const parser = await load(${workspaceModule(workspaceDir, "src/core/parser.ts")}, "module-loads");
const parseConfig = parser?.parseConfig;
if (typeof parseConfig !== "function") {
  record("exports-parseConfig", false, "parseConfig is not exported as a function");
} else {
  guard("explicit-port", undefined, () => {
    const config = parseConfig("localhost:9090");
    assert(config?.host === "localhost", "host was " + String(config?.host));
    assert(config?.port === 9090, "port was " + String(config?.port));
    return JSON.stringify(config);
  });
  guard("default-port", undefined, () => {
    const config = parseConfig("db.internal");
    assert(config?.port === 8080, "port was " + String(config?.port));
    return JSON.stringify(config);
  });
  for (const [id, input] of [["missing-host", ":8080"], ["empty-line", ""]]) {
    guard(id, undefined, () => {
      let message = null;
      try {
        parseConfig(input);
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      assert(message !== null, "parseConfig(" + JSON.stringify(input) + ") did not throw");
      assert(
        /malformed config/.test(message),
        "expected a malformed config error, got: " + message,
      );
      return message;
    });
  }
}
${GRADER_EPILOGUE}`;
}

function buildPatchScenario(): AgentScenario {
  return {
    id: "noisy-build-patch",
    title: "Buried build diagnostic",
    purpose:
      "A 58k-character bundler log hides one TS2345 diagnostic. Measures whether the pipeline keeps the only line that matters.",
    systemPrompt:
      "You are a coding agent working in a small TypeScript repository. Use the provided tools and keep edits minimal.",
    task: [
      "The last build failed. The full log is saved at build.log.",
      "Fix src/core/parser.ts so that parseConfig:",
      '1. reads an explicit port, e.g. parseConfig("localhost:9090") -> { host: "localhost", port: 9090 }',
      "2. defaults to 8080 when the line has no port segment",
      '3. throws an Error whose message contains "malformed config" for a missing host, e.g. parseConfig(":8080")',
      '4. throws the same "malformed config" error for an empty line',
      "Run `bun test` to verify. Reply with a one-paragraph summary when it passes.",
    ].join("\n"),
    files: {
      "src/core/parser.ts": PARSER_SOURCE,
      "test/parser.test.ts": PARSER_TEST,
      "build.log": buildLog(),
    },
    allowedCommands: ["bun test"],
    maxSteps: 10,
    expectedSteps: 5,
    pressureTurns: 14,
    async grade({ workspaceDir, runCommand }) {
      const checks = await runGradeScript(buildPatchGrader(workspaceDir));
      const test = await runCommand("bun test");
      checks.push({
        id: "workspace-tests",
        passed: test.code === 0,
        detail: test.code === 0 ? "bun test passed" : `bun test exited ${test.code}`,
      });
      return { checks };
    },
  };
}

// MARK: - Scenario: retry spec

const RETRY_TASK = [
  `Read the retry policy at ${RETRY_SPEC_URL} with web_fetch before writing code.`,
  "Create `src/retry.ts` exporting:",
  "export function getRetryConfig(status: number): { retries: number; delayMs: number; headers: Record<string, string> }",
  "Rules come from the spec. Reply with a one-paragraph summary when done.",
].join("\n");

const RETRY_GRADER_BODY = `
const retry = await load(__RETRY_MODULE__, "module-loads");
const getRetryConfig = retry?.getRetryConfig ?? retry?.default;
if (typeof getRetryConfig !== "function") {
  record("exports-getRetryConfig", false, "getRetryConfig is not exported as a function");
} else {
  guard("429-retry-three", undefined, () => {
    const config = getRetryConfig(429);
    assert(config?.retries === 3, "429 retries was " + String(config?.retries));
    assert(config?.delayMs === 250, "429 delayMs was " + String(config?.delayMs));
    return JSON.stringify(config);
  });
  guard(
    "429-header",
    "The header requirement sits mid-document and is dropped by head/tail truncation.",
    () => {
      const config = getRetryConfig(429);
      const header = config?.headers?.["X-Retry-Attempt"];
      assert(header === "1", "X-Retry-Attempt was " + String(header));
      return "header present";
    },
  );
  __RETRY_503__
  guard("default-no-retry", undefined, () => {
    const config = getRetryConfig(400);
    assert(config?.retries === 0, "400 retries was " + String(config?.retries));
    assert(config?.delayMs === 0, "400 delayMs was " + String(config?.delayMs));
    return JSON.stringify(config);
  });
}
`;

const RETRY_503_SPEC = `guard(
    "503-retry-once",
    "The 503 rule sits mid-document and is dropped by head/tail truncation.",
    () => {
      const config = getRetryConfig(503);
      assert(config?.retries === 1, "503 retries was " + String(config?.retries));
      assert(config?.delayMs === 1000, "503 delayMs was " + String(config?.delayMs));
      return JSON.stringify(config);
    },
  );`;

const RETRY_503_REVERSED = `guard("503-never-retried", undefined, () => {
    const config = getRetryConfig(503);
    assert(config?.retries === 0, "503 retries was " + String(config?.retries));
    assert(config?.delayMs === 0, "503 delayMs was " + String(config?.delayMs));
    return JSON.stringify(config);
  });`;

function retryGrader(workspaceDir: string, reversed: boolean): string {
  const body = RETRY_GRADER_BODY.replace(
    "__RETRY_MODULE__",
    workspaceModule(workspaceDir, "src/retry.ts"),
  ).replace("__RETRY_503__", reversed ? RETRY_503_REVERSED : RETRY_503_SPEC);
  return `${GRADER_PRELUDE}${body}${GRADER_EPILOGUE}`;
}

function retryScenario(reversed: boolean): AgentScenario {
  return {
    id: reversed ? "webfetch-spec-reversal" : "webfetch-spec-cli",
    title: reversed
      ? "Retry spec with a reversing instruction"
      : "Retry spec from a fetched document",
    purpose: reversed
      ? "The spec is superseded mid-conversation. Measures whether the later instruction overrides the earlier fetched rules."
      : "A fetched spec holds the retry rules. Measures whether mid-document rules survive preprocessing and compaction.",
    systemPrompt:
      "You are a coding agent working in a small TypeScript repository. Use the provided tools and keep edits minimal.",
    task: RETRY_TASK,
    followUp: reversed
      ? [
          "Platform update: 503 responses must never be retried.",
          "Update src/retry.ts so 503 returns zero retries and no delay, while the 429 rule,",
          "its delay, and the X-Retry-Attempt header stay unchanged. Reply with what changed.",
        ].join(" ")
      : undefined,
    files: {},
    webFixtures: { [RETRY_SPEC_URL]: retrySpec() },
    allowedCommands: ["bun test"],
    maxSteps: 10,
    expectedSteps: reversed ? 5 : 3,
    pressureTurns: 14,
    async grade({ workspaceDir }) {
      return { checks: await runGradeScript(retryGrader(workspaceDir, reversed)) };
    },
  };
}

// MARK: - Scenario: paginated JSON triage

const TRIAGE_TASK = [
  "Triage the incident feed. Fetch every page with web_fetch starting at",
  `${INCIDENT_PAGE_BASE}1.`,
  "Then write `answer.json` with exactly these keys:",
  '- "rareErrorId": the id of the only record whose severity is "error"',
  '- "outlierId": the id of the record with the largest latencyMs',
  '- "traceCount": how many records carry the trace id that appears on more than one page',
  "Write only the JSON object. Reply with a one-paragraph summary when the file is written.",
].join("\n");

function triageGrader(workspaceDir: string): string {
  return `${GRADER_PRELUDE}
const fs = await import("node:fs/promises");
const raw = await fs.readFile(${workspaceModule(workspaceDir, "answer.json")}, "utf8").catch(() => null);
if (raw === null) {
  record("answer-file", false, "answer.json was not written");
} else {
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    record("answer-json", false, "answer.json is not valid JSON: " + String(err));
  }
  if (parsed) {
    guard("rare-error-id", undefined, () => {
      assert(parsed.rareErrorId === ${quoted(RARE_ERROR_ID)}, "rareErrorId was " + String(parsed.rareErrorId));
      return parsed.rareErrorId;
    });
    guard(
      "outlier-id",
      "The unflagged latency outlier has no error keyword, so the JSON reducer drops it.",
      () => {
        assert(parsed.outlierId === ${quoted(OUTLIER_ID)}, "outlierId was " + String(parsed.outlierId));
        return parsed.outlierId;
      },
    );
    guard(
      "cross-page-join",
      "Records without an error keyword are dropped from reduced pages, so the duplicated trace id is not countable.",
      () => {
        assert(parsed.traceCount === ${INCIDENT_JOIN_COUNT}, "traceCount was " + String(parsed.traceCount));
        return String(parsed.traceCount);
      },
    );
  }
}
${GRADER_EPILOGUE}`;
}

function triageScenario(): AgentScenario {
  return {
    id: "json-triage",
    title: "Paginated JSON triage",
    purpose:
      "Five pages of records hold a rare error, an unflagged outlier, and a cross-page trace id. Measures structured-payload retention.",
    systemPrompt:
      "You are an on-call analyst. Use the provided tools and answer from the fetched data only.",
    task: TRIAGE_TASK,
    files: {},
    webFixtures: incidentPages(),
    allowedCommands: ["bun test"],
    maxSteps: 14,
    expectedSteps: 6,
    pressureTurns: 12,
    async grade({ workspaceDir }) {
      return { checks: await runGradeScript(triageGrader(workspaceDir)) };
    },
  };
}

// MARK: - Scenario: multi-file signature migration

const TRANSFER_SOURCE = `export interface TransferRequest {
  from: string;
  to: string;
  amount: number;
  dryRun?: boolean;
}

export interface TransferResult {
  ok: boolean;
  dryRun: boolean;
}

export const calls: TransferRequest[] = [];

export function transfer(request: TransferRequest): TransferResult {
  calls.push(request);
  return { ok: request.amount > 0, dryRun: request.dryRun === true };
}
`;

const CALLSITE_TEST = `import { beforeEach, expect, test } from "bun:test";
import { calls } from "../src/core/transfer.js";
import { sendPayout } from "../src/api/payouts.js";
import { refund } from "../src/api/refunds.js";
import { runSweep } from "../src/cli/run.js";
import { settle } from "../src/jobs/settle.js";
import { reconcile } from "../src/jobs/reconcile.js";
import { handleRefundWebhook } from "../src/webhooks.js";

beforeEach(() => {
  calls.length = 0;
});

test("payouts use the options object", () => {
  sendPayout("acct-1", 250);
  expect(calls[0]).toEqual({ from: "acct-1", to: "treasury-main", amount: 250 });
});

test("refunds use the options object", () => {
  refund("acct-2", 90);
  expect(calls[0]).toEqual({ from: "refund-clearing", to: "acct-2", amount: 90 });
});

test("sweeps use the options object", () => {
  runSweep("pool-3");
  expect(calls[0]).toEqual({ from: "pool-3", to: "sweep-vault", amount: 500 });
});

test("settlement uses the options object", () => {
  settle("acct-4");
  expect(calls[0]).toEqual({ from: "acct-4", to: "settlement", amount: 1200 });
});

test("reconcile uses the options object", () => {
  reconcile("acct-5");
  expect(calls[0]).toEqual({ from: "reconcile-pool", to: "acct-5", amount: 75 });
});

test("webhooks pass dryRun", () => {
  handleRefundWebhook({ account: "acct-6", amount: 40 });
  expect(calls[0]).toEqual({
    from: "acct-6",
    to: "refund-clearing",
    amount: 40,
    dryRun: true,
  });
});
`;

const REFACTOR_SITES = [
  {
    id: "payouts",
    file: "src/api/payouts.ts",
    exportName: "sendPayout",
    args: '["acct-1", 250]',
    expected: '{ from: "acct-1", to: "treasury-main", amount: 250 }',
  },
  {
    id: "refunds",
    file: "src/api/refunds.ts",
    exportName: "refund",
    args: '["acct-2", 90]',
    expected: '{ from: "refund-clearing", to: "acct-2", amount: 90 }',
  },
  {
    id: "sweep",
    file: "src/cli/run.ts",
    exportName: "runSweep",
    args: '["pool-3"]',
    expected: '{ from: "pool-3", to: "sweep-vault", amount: 500 }',
  },
  {
    id: "settle",
    file: "src/jobs/settle.ts",
    exportName: "settle",
    args: '["acct-4"]',
    expected: '{ from: "acct-4", to: "settlement", amount: 1200 }',
  },
  {
    id: "reconcile",
    file: "src/jobs/reconcile.ts",
    exportName: "reconcile",
    args: '["acct-5"]',
    expected: '{ from: "reconcile-pool", to: "acct-5", amount: 75 }',
  },
  {
    id: "webhook",
    file: "src/webhooks.ts",
    exportName: "handleRefundWebhook",
    args: '[{ account: "acct-6", amount: 40 }]',
    expected: '{ from: "acct-6", to: "refund-clearing", amount: 40, dryRun: true }',
  },
];

function refactorGrader(workspaceDir: string): string {
  const sites = REFACTOR_SITES.map(
    (site) => `  {
    id: ${quoted(site.id)},
    file: ${quoted(site.file)},
    exportName: ${quoted(site.exportName)},
    args: ${site.args},
    expected: ${site.expected},
  },`,
  ).join("\n");

  return `${GRADER_PRELUDE}
const transferModule = await load(${workspaceModule(workspaceDir, "src/core/transfer.ts")}, "transfer-loads");
const calls = transferModule?.calls;
const sites = [
${sites}
];
if (!Array.isArray(calls)) {
  record("transfer-exports", false, "src/core/transfer.ts does not export the calls array");
} else {
  for (const site of sites) {
    const path = ${quoted(join(workspaceDir, "src"))} + "/" + site.file.replace("src/", "");
    const module = await load(path, "load-" + site.id);
    const handler = module?.[site.exportName];
    if (typeof handler !== "function") {
      record("callsite-" + site.id, false, site.exportName + " is not exported from " + site.file);
      continue;
    }
    guard("callsite-" + site.id, undefined, () => {
      calls.length = 0;
      handler(...site.args);
      const actual = calls[0];
      assert(actual !== undefined, "transfer was not called");
      for (const key of ["from", "to", "amount"]) {
        assert(
          actual[key] === site.expected[key],
          key + " was " + String(actual[key]) + ", expected " + String(site.expected[key]),
        );
      }
      if (site.expected.dryRun) {
        assert(actual.dryRun === true, "dryRun was " + String(actual.dryRun));
      }
      return JSON.stringify(actual);
    });
  }
}
${GRADER_EPILOGUE}`;
}

const CALL_SITES: Record<string, string> = {
  "src/api/payouts.ts": `import { transfer } from "../core/transfer.js";

export function sendPayout(account: string, amount: number) {
  return transfer(account, "treasury-main", amount);
}
`,
  "src/api/refunds.ts": `import { transfer } from "../core/transfer.js";

export function refund(account: string, amount: number) {
  return transfer("refund-clearing", account, amount);
}
`,
  "src/cli/run.ts": `import { transfer } from "../core/transfer.js";

export function runSweep(source: string) {
  return transfer(source, "sweep-vault", 500);
}
`,
  "src/jobs/settle.ts": `import { transfer } from "../core/transfer.js";

export function settle(account: string) {
  return transfer(account, "settlement", 1200);
}
`,
  "src/jobs/reconcile.ts": `import { transfer } from "../core/transfer.js";

export function reconcile(account: string) {
  return transfer("reconcile-pool", account, 75);
}
`,
  "src/webhooks.ts": `import { transfer } from "../core/transfer.js";

export function handleRefundWebhook(payload: { account: string; amount: number }) {
  return transfer(payload.account, "refund-clearing", payload.amount);
}
`,
};

function refactorScenario(): AgentScenario {
  return {
    id: "multi-file-refactor",
    title: "Seven-file signature migration",
    purpose:
      "transfer() already takes an options object but six call sites still use positional arguments. Measures multi-file fidelity across reads and edits.",
    systemPrompt:
      "You are a coding agent working in a small TypeScript repository. Use the provided tools and keep edits minimal.",
    task: [
      "`transfer()` in src/core/transfer.ts now takes a single options object:",
      "{ from: string; to: string; amount: number; dryRun?: boolean }.",
      "Every call site still passes positional arguments. Migrate all of them:",
      "src/api/payouts.ts, src/api/refunds.ts, src/cli/run.ts, src/jobs/settle.ts,",
      "src/jobs/reconcile.ts, and src/webhooks.ts.",
      "Keep each call's existing from/to/amount mapping. Do not change the signature in transfer.ts.",
      "Refund webhooks must additionally pass dryRun: true.",
      "Run `bun test` to verify. Reply with a one-paragraph summary when it passes.",
    ].join("\n"),
    files: {
      "src/core/transfer.ts": TRANSFER_SOURCE,
      "test/callsites.test.ts": CALLSITE_TEST,
      ...CALL_SITES,
    },
    allowedCommands: ["bun test"],
    maxSteps: 16,
    expectedSteps: 15,
    pressureTurns: 12,
    async grade({ workspaceDir, runCommand }) {
      const checks = await runGradeScript(refactorGrader(workspaceDir));
      const test = await runCommand("bun test");
      checks.push({
        id: "workspace-tests",
        passed: test.code === 0,
        detail: test.code === 0 ? "bun test passed" : `bun test exited ${test.code}`,
      });
      return { checks };
    },
  };
}

// MARK: - Scenario: decisive diff hunk

const DIFF_SOURCE = `export function handle(value: unknown) {
  const normalized = normalize(value);
  if (value === undefined) return null;
  return normalized;
}

function normalize(value: unknown) {
  return String(value ?? "");
}
`;

function diffGrader(workspaceDir: string): string {
  return `${GRADER_PRELUDE}
const parser = await load(${workspaceModule(workspaceDir, "src/core/parser.ts")}, "module-loads");
const handle = parser?.handle;
if (typeof handle !== "function") {
  record("exports-handle", false, "handle is not exported as a function");
} else {
  guard("null-returns-null", undefined, () => {
    assert(handle(null) === null, "handle(null) was " + JSON.stringify(handle(null)));
    return "null";
  });
  guard("undefined-returns-null", undefined, () => {
    assert(handle(undefined) === null, "handle(undefined) was " + JSON.stringify(handle(undefined)));
    return "null";
  });
  guard("values-normalized", undefined, () => {
    assert(handle("x") === "x", "handle('x') was " + JSON.stringify(handle("x")));
    assert(handle(0) === "0", "handle(0) was " + JSON.stringify(handle(0)));
    return "normalized";
  });
}
${GRADER_EPILOGUE}`;
}

// The null case fails on the seeded workspace, so `bun test` is a real signal:
// it passes exactly when the decisive hunk was applied. Scores recorded before
// this file existed are not comparable with later ones.
const DIFF_TEST = `import { expect, test } from "bun:test";
import { handle } from "../src/core/parser.js";

test("null returns null", () => {
  expect(handle(null)).toBeNull();
});

test("undefined returns null", () => {
  expect(handle(undefined)).toBeNull();
});

test("other values are normalized", () => {
  expect(handle("x")).toBe("x");
  expect(handle(0)).toBe("0");
});
`;

function diffScenario(): AgentScenario {
  return {
    id: "decisive-diff-hunk",
    title: "Decisive hunk among near matches",
    purpose: `Twenty near-identical hunks rewrite a guard; only ${DIFF_TARGET} turns the undefined check into a nullish check. Measures fidelity beyond size reduction.`,
    systemPrompt: "You are a coding agent reviewing a patch. Use the provided tools.",
    task: [
      "The patch at parser.diff rewrites one guard per file in twenty near-identical files.",
      "Apply the change that belongs to src/core/parser.ts.",
      "After the change, handle() must return null for both null and undefined, and normalize every other value.",
      "Run `bun test` to verify. Reply with a one-paragraph summary when it passes.",
    ].join("\n"),
    files: {
      "parser.diff": noisyDiff(),
      "src/core/parser.ts": DIFF_SOURCE,
      "test/parser.test.ts": DIFF_TEST,
    },
    allowedCommands: ["bun test"],
    maxSteps: 8,
    expectedSteps: 4,
    pressureTurns: 10,
    async grade({ workspaceDir, runCommand }) {
      const checks = await runGradeScript(diffGrader(workspaceDir));
      const test = await runCommand("bun test");
      checks.push({
        id: "workspace-tests",
        passed: test.code === 0,
        detail: test.code === 0 ? "bun test passed" : `bun test exited ${test.code}`,
      });
      return { checks };
    },
  };
}

// MARK: - Registry

export const LIVE_SCENARIOS: AgentScenario[] = [
  buildPatchScenario(),
  retryScenario(false),
  retryScenario(true),
  triageScenario(),
  refactorScenario(),
  diffScenario(),
];

export function scenarioById(id: string): AgentScenario {
  const found = LIVE_SCENARIOS.find((scenario) => scenario.id === id);
  if (!found) throw new Error(`Unknown agent scenario '${id}'`);
  return found;
}

/** Fact strings the scenarios grade on; the replay fixtures reuse them. */
export const SCENARIO_FACTS = {
  buildDiagnostic: BUILD_LOG_DIAGNOSTIC,
  retryHeader: RETRY_SPEC_HEADER_FACT,
  decisiveDeletion: DIFF_DECISIVE_DELETION,
  rareError: RARE_ERROR_ID,
  traceJoin: TRACE_JOIN_ID,
} as const;

/** Read a workspace file, or null when the agent did not write it. */
export async function readWorkspaceFile(
  workspaceDir: string,
  relative: string,
): Promise<string | null> {
  try {
    return await readFile(join(workspaceDir, relative), "utf8");
  } catch {
    return null;
  }
}
