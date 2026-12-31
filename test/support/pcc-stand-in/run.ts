// ============================================================================
// run.ts — Run the live scorecards, or any command, against the PCC stand-in.
//
//   bun run eval:stand-in --help
//
// It starts the stand-in on a private socket, points one child command at it,
// marks every line the child prints, saves the result, and cleans up. Nothing is
// sent to a provider or to PCC without --yes.
// ============================================================================

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { defaultFmServeSocket, fmServeHealth } from "fm-serve-anywhere";
import {
  PCC_EVAL_DAILY_CAP,
  evalLedgerPath,
  planRequests,
  selectEvals,
  standInPlanEnv,
} from "../agent-eval/request-budget.js";
import {
  type ModelRole,
  type StandInConfig,
  type StandInModel,
  ensureHome,
  initConfig,
  loadConfig,
  standInHome,
} from "./config.js";
import { type CostEstimate, estimateRun, formatTokens, formatUsd } from "./estimate.js";
import { startFakeProvider } from "./fake-provider.js";
import { SpendGuard } from "./limits.js";
import { createProvider } from "./provider.js";
import { APPROVED_PCC_PROMPTS, PccLedger, RecordingStore, describeQuotaReset, lockPcc } from "./recordings.js";
import { type Backend, type RequestRecord, startPccStandIn } from "./server.js";
import { type RunScores, describeSpread, readRow } from "./spread.js";
import { checkHosts } from "./upstream.js";

const HELP = `Run the live scorecards against a stand-in for PCC.

  bun run eval:stand-in [options]                 the scorecards
  bun run eval:stand-in [options] -- <command>    any other command

Options
  --init               write an example provider config, then exit
  --mode live          a substitute model answers (default)
  --mode replay        saved PCC replies answer; free, and fails on a new prompt
  --mode record        REAL PCC answers and its replies are saved
  --model main         main (default) or second, as named in the config
  --set core           core (default) or full
  --repeat <n>         run the scorecards n times and show how much scores move
  --max-requests <n>   stop after n requests, all repeats together
  --max-cost <usd>     stop before passing this amount (default 5); needs a price
  --quota <n>          behave as if PCC's quota ran out after n requests
  --pace               take about as long as PCC would
  --fake               use a fake provider: no key, no cost, no model
  --yes                really send requests; without it, only show the plan

FM_SERVER_EVAL_CASE=<id> picks one case or scenario.
`;

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SCORECARDS = [
  "bun",
  "test",
  "./test/eval/ContextSuite.eval.test.ts",
  "./test/eval/AgentLoop.eval.test.ts",
];
const DEFAULT_MAX_USD = 5;
const DEFAULT_COMMAND_REQUESTS = 40;

type Mode = "live" | "replay" | "record";

interface Args {
  mode: Mode;
  role: ModelRole;
  set: "core" | "full";
  maxRequests?: number;
  repeat: number;
  maxUsd?: number;
  quota?: number;
  pace: boolean;
  fake: boolean;
  yes: boolean;
  command: string[];
}

class UsageError extends Error {}

export function parseCommandLine(argv: string[]): Args | "help" | "init" {
  const split = argv.indexOf("--");
  const { values } = parseArgs({
    args: split === -1 ? argv : argv.slice(0, split),
    options: {
      help: { type: "boolean", short: "h" },
      init: { type: "boolean" },
      mode: { type: "string", default: "live" },
      model: { type: "string", default: "main" },
      set: { type: "string", default: "core" },
      repeat: { type: "string", default: "1" },
      "max-requests": { type: "string" },
      "max-cost": { type: "string" },
      quota: { type: "string" },
      pace: { type: "boolean", default: false },
      fake: { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
    },
  });
  if (values.help) return "help";
  if (values.init) return "init";
  const oneOf = <T extends string>(name: string, value: string, allowed: readonly T[]): T => {
    const match = allowed.find((item) => item === value);
    if (!match) throw new UsageError(`--${name} must be ${allowed.join(", ")}; got '${value}'`);
    return match;
  };
  const positive = (name: string, value: string | undefined, integer: boolean) => {
    if (value === undefined) return undefined;
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0 || (integer && !Number.isInteger(number))) {
      throw new UsageError(`--${name} must be a positive ${integer ? "whole " : ""}number`);
    }
    return number;
  };
  const mode = oneOf("mode", values.mode, ["live", "replay", "record"] as const);
  if (values.fake && mode !== "live") throw new UsageError("--fake only works with --mode live");
  if (values.quota && mode !== "live") throw new UsageError("--quota only works with --mode live");
  const command = split === -1 ? [] : argv.slice(split + 1);
  const repeat = positive("repeat", values.repeat, true) ?? 1;
  if (repeat > 1 && (mode !== "live" || command.length > 0)) {
    throw new UsageError("--repeat only works for the scorecards with --mode live");
  }
  return {
    mode,
    role: oneOf("model", values.model, ["main", "second"] as const),
    set: oneOf("set", values.set, ["core", "full"] as const),
    maxRequests: positive("max-requests", values["max-requests"], true),
    maxUsd: positive("max-cost", values["max-cost"], false),
    repeat,
    quota: positive("quota", values.quota, true),
    pace: values.pace,
    fake: values.fake,
    yes: values.yes,
    command,
  };
}

/** The child must not see the key, under the configured name or any other. */
export function childEnv(
  env: Record<string, string | undefined>,
  secret: string | undefined,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !(secret && entry[1].includes(secret)),
    ),
  );
}

async function main(argv: string[]): Promise<number> {
  const args = parseCommandLine(argv);
  if (args === "help") {
    console.log(HELP);
    return 0;
  }
  const home = standInHome();
  if (args === "init") {
    const { path, created } = initConfig(home);
    console.log(
      created
        ? `Created ${path}. Check it before the first run.`
        : `${path} already exists; left as it is.`,
    );
    return 0;
  }

  const scorecards = args.command.length === 0;
  const evalEnv = { ...process.env, FM_SERVER_EVAL_SET: args.set };
  const plan = scorecards
    ? planRequests("pcc", selectEvals("pcc", evalEnv), standInPlanEnv())
    : undefined;
  const ledger = new PccLedger(join(home, "pcc-ledger.txt"));
  const store = new RecordingStore(join(home, "recordings"));

  let maxRequests =
    args.maxRequests ?? (plan ? plan.total.worst * args.repeat : DEFAULT_COMMAND_REQUESTS);
  let maxUsd: number | undefined;
  let config: StandInConfig | undefined;
  let model: StandInModel | undefined;
  let secret: string | undefined;
  let estimate: CostEstimate | undefined;
  let label: string;
  const planned: string[] = [];

  if (args.mode === "live") {
    config = args.fake
      ? { baseUrl: "", models: { main: { id: "fake", extraBody: {} } } }
      : loadConfig(home);
    model = args.fake ? config.models.main : config.models[args.role];
    if (!model)
      throw new UsageError("The config names no second model; add it under models.second");
    const priced = model.inputPerMTok !== undefined;
    if (!priced && args.maxUsd !== undefined) {
      throw new UsageError("--max-cost needs the model's prices in the config; use --max-requests");
    }
    maxUsd = priced ? (args.maxUsd ?? DEFAULT_MAX_USD) : undefined;
    secret = config.apiKeyEnv ? process.env[config.apiKeyEnv]?.trim() || undefined : undefined;
    label = args.fake ? "STAND-IN fake provider" : `STAND-IN ${model.id}, uncalibrated`;
    if (args.fake) {
      planned.push("Provider        fake, on this Mac; costs nothing and measures no model");
    } else {
      planned.push(
        `Provider        ${new URL(config.baseUrl).host}, model ${model.id}`,
        config.apiKeyEnv
          ? `API key         ${secret ? "set" : "NOT SET"} (environment variable ${config.apiKeyEnv})`
          : "API key         none, per the config",
      );
    }
    if (args.repeat > 1)
      planned.push(`Runs            ${args.repeat}, with the counts below for all`);
    if (plan) {
      estimate = estimateRun(plan, model, args.repeat);
      const { requests, tokens } = estimate;
      planned.push(
        `Requests        about ${requests.expected}, at most ${Math.min(maxRequests, requests.worst)}`,
        `Tokens          about ${formatTokens(tokens.input)} in, ${formatTokens(tokens.output)} out`,
      );
      if (args.pace) {
        planned.push(
          `Model time      about ${Math.round(estimate.pacedMinutes)} minutes at PCC's pace`,
        );
      }
    } else {
      planned.push(`Requests        at most ${maxRequests}; no estimate for a custom command`);
    }
    if (!args.fake && !priced) {
      planned.push("Cost            price unknown, so only the request cap limits this run");
    } else if (!args.fake) {
      if (estimate) {
        planned.push(
          `Estimated cost  about ${formatUsd(estimate.expectedUsd)}, ${formatUsd(estimate.worstUsd)} if every request is used and full`,
        );
      }
      planned.push(
        `Prices          $${model.inputPerMTok} in, $${model.outputPerMTok} out per million tokens, from the config`,
        `Hard stop       before passing ${formatUsd(maxUsd)}`,
      );
    }
    if (args.quota) planned.push(`Pretend quota   spent after ${args.quota} requests`);
  } else if (args.mode === "replay") {
    label = "STAND-IN replay of recorded PCC";
    const { prompts, builds } = store.summary();
    planned.push(
      `Recordings      ${prompts} prompts, from macOS build ${builds.join(", ") || "none"}`,
      "Cost            none; nothing leaves this Mac",
    );
    if (prompts === 0) throw new UsageError("There are no PCC recordings to replay yet");
  } else {
    label = "REAL PCC, recording";
    const evalLedger = new PccLedger(evalLedgerPath(home), Date.now, {
      perDay: PCC_EVAL_DAILY_CAP,
    });
    const evalRemaining = evalLedger.remaining();
    maxRequests = Math.min(
      args.maxRequests ?? APPROVED_PCC_PROMPTS.perDay,
      ledger.remaining(),
      evalRemaining,
    );
    planned.push(
      `REAL PCC        up to ${maxRequests} prompts from the Apple ID's daily allowance`,
      `Approved left   ${ledger.remaining()} now (${APPROVED_PCC_PROMPTS.perDay} per day, resets ${describeQuotaReset(ledger.quotaDay())}, ${APPROVED_PCC_PROMPTS.total} in total)`,
      `Eval budget     ${evalRemaining} of ${PCC_EVAL_DAILY_CAP} left today (resets ${describeQuotaReset(evalLedger.quotaDay())}), shared with live eval runs`,
    );
    if (maxRequests === 0) {
      throw new UsageError(
        "No approved PCC prompts are left for now (calibration/record or eval daily budget)",
      );
    }
  }

  console.log(`PCC stand-in plan\n  ${planned.join("\n  ")}`);
  const spends = args.mode === "record" || (args.mode === "live" && !args.fake);
  if (config?.apiKeyEnv && !secret) {
    throw new UsageError(`Set ${config.apiKeyEnv} first; see test/support/pcc-stand-in/README.md`);
  }
  if (spends && !args.yes) {
    console.log("\nNothing was sent. Add --yes to start.");
    return 0;
  }

  // The override may name a stand-in from an outer run; use the default socket.
  const { FM_SERVE_ANYWHERE_SERVE_SOCK: _, ...plainEnv } = process.env;
  const realSocket = defaultFmServeSocket(plainEnv);
  const upstreamSocket = (await fmServeHealth(realSocket)) ? realSocket : undefined;
  if (args.mode === "record" && !upstreamSocket) {
    throw new UsageError("Recording needs the real `fm serve` running in Terminal");
  }

  const fake = args.fake ? startFakeProvider() : undefined;
  if (fake && config) config.baseUrl = fake.baseUrl;
  let backend: Backend;
  const guard = new SpendGuard(maxRequests, maxUsd);
  const macosBuild = execFileSync("sw_vers", ["-buildVersion"], { encoding: "utf8" }).trim();
  if (config && model) {
    const provider = createProvider({ config, model, apiKey: secret });
    backend = { mode: "live", provider, guard };
  } else if (args.mode === "replay") {
    backend = { mode: "replay", store };
  } else {
    backend = { mode: "record", store, guard, ledger, macosBuild };
  }

  ensureHome(home);
  const unlock = args.mode === "record" ? lockPcc(home) : undefined;
  const startedAt = new Date();
  const resultDir = join(
    home,
    "results",
    `${startedAt.toISOString().replace(/[:.]/g, "-")}-${label.replace(/[^A-Za-z0-9.]+/g, "-")}`,
  );
  mkdirSync(resultDir, { recursive: true, mode: 0o700 });

  const command = scorecards ? SCORECARDS : args.command;
  // Written as it arrives, so an interrupted run keeps the rows it paid for.
  const scorecard = join(resultDir, "scorecard.txt");
  writeFileSync(scorecard, "", { mode: 0o600 });
  const printer = (prefix: string) => (line: string) => {
    const marked = `[${prefix}] ${line}`;
    appendFileSync(scorecard, `${marked}\n`);
    console.log(marked);
  };

  let interrupted = false;
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const interrupt = () => {
    interrupted = true;
    child?.kill("SIGTERM");
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);

  const { quota, pace } = args;
  /** A fresh stand-in per run, so pretend quota restarts; the spending guard is shared. */
  async function runOnce(print: (line: string) => void) {
    const standIn = startPccStandIn({
      backend,
      label,
      upstreamSocket,
      quota,
      pace,
      fmBinary: process.env.FM_BIN_PATH,
    });
    const scores: RunScores = new Map();
    let exitCode = 1;
    try {
      const running = Bun.spawn(command, {
        cwd: ROOT,
        env: {
          ...childEnv(evalEnv, secret),
          ...standIn.env,
          FM_SERVER_EVAL: "1",
          FM_SERVER_EVAL_MODEL: "pcc",
          FM_SERVER_EVAL_MAX_REQUESTS: String(maxRequests - guard.requests),
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      child = running;
      const output = (line: string) => {
        const row = readRow(line);
        if (row) scores.set(...row);
        print(line);
      };
      await Promise.all([eachLine(running.stdout, output), eachLine(running.stderr, print)]);
      exitCode = await running.exited;
    } finally {
      await standIn.stop();
    }
    const summary = summarize(standIn.requests, guard.stopReason);
    for (const line of summary.lines) print(line);
    return { exitCode, scores, summary, requests: standIn.requests };
  }

  const runs: Array<Awaited<ReturnType<typeof runOnce>>> = [];
  try {
    for (let index = 1; index <= args.repeat; index += 1) {
      if (interrupted || guard.stopReason || guard.requests >= maxRequests) break;
      runs.push(await runOnce(printer(args.repeat > 1 ? `${label}, run ${index}` : label)));
    }
  } finally {
    unlock?.();
    await fake?.stop();
  }

  const print = printer(label);
  const overall = summarize(
    runs.flatMap((run) => run.requests),
    guard.stopReason,
  );
  if (runs.length < args.repeat) {
    print("");
    print(`Only ${runs.length} of ${args.repeat} runs were started.`);
  }
  if (args.repeat > 1) for (const line of overall.lines) print(line);
  if (scorecards && args.mode === "live") {
    for (const line of describeSpread(runs.map((run) => run.scores))) print(line);
  }

  writeFileSync(
    join(resultDir, "summary.json"),
    `${JSON.stringify(
      {
        label,
        standIn: args.mode !== "record",
        mode: args.mode,
        gateway: config && !args.fake ? new URL(config.baseUrl).host : undefined,
        model,
        command: scorecards ? `scorecards, ${args.set} set` : command,
        startedAt: startedAt.toISOString(),
        macosBuild,
        commit: execFileSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
        estimate,
        ...overall.totals,
        runs: runs.map(({ exitCode, scores, summary, requests }) => ({
          exitCode,
          scores: Object.fromEntries(scores),
          ...summary.totals,
          requests,
        })),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  console.log(`\nSaved to ${resultDir.replace(homedir(), "~")}`);
  const failed = runs.find((run) => run.exitCode !== 0);
  if (failed) return failed.exitCode;
  return overall.unusable > 0 || interrupted || runs.length < args.repeat ? 1 : 0;
}

/** Rows that met these outcomes say nothing about any model. */
const UNUSABLE = new Set<RequestRecord["outcome"]>(["failed", "blocked", "no recording"]);

export function summarize(requests: RequestRecord[], stopReason: string | undefined) {
  const total = (pick: (item: RequestRecord) => number) =>
    requests.reduce((sum, item) => sum + pick(item), 0);
  const answered = requests.filter((item) => item.outcome === "answered");
  const broken = requests.filter((item) => UNUSABLE.has(item.outcome));
  const thinking = answered.filter((item) => item.thinking).length;
  const rebuilt = answered.filter((item) => item.rebuiltCall).length;
  const empty = answered.filter((item) => item.empty).length;
  const cutOff = answered.filter((item) => item.cutOff).length;
  const unmeasured = answered.filter((item) => item.measured === false).length;
  const hosts = checkHosts(answered.flatMap((item) => item.upstream ?? []));
  const sources = [...new Set(answered.flatMap((item) => item.servedBy ?? []))];
  const unpriced = answered.some((item) => item.upstream && item.costUsd === undefined);
  const totals = {
    sent: requests.length,
    answered: answered.length,
    overflow: requests.filter((item) => item.outcome === "overflow").length,
    unusable: broken.length,
    promptTokens: total((item) => item.promptTokens),
    completionTokens: total((item) => item.completionTokens),
    rebuiltCalls: answered.filter((item) => item.rebuiltCall).length,
    largestPrompt: Math.max(0, ...requests.map((item) => item.promptTokens)),
    costUsd: unpriced ? undefined : total((item) => item.costUsd ?? 0),
    hosts,
    stopReason,
  };
  const lines = [
    "",
    `Stand-in summary: ${totals.answered} of ${totals.sent} requests answered, ${totals.overflow} over the window`,
    `Tokens: ${totals.promptTokens} in (largest prompt ${totals.largestPrompt}), ${totals.completionTokens} out`,
    `Cost: ${formatUsd(totals.costUsd)}`,
    "Answered by:",
    ...Object.entries(hosts.seen).map(([name, count]) => `  - ${name}: ${count} replies`),
    ...sources.map((name) => `  - ${name}`),
  ];
  if (hosts.changed) {
    lines.push("HOST CHANGED during this run: score differences may come from the host");
  }
  if (hosts.unknown > 0) {
    lines.push(
      `HOST UNKNOWN for ${hosts.unknown} of ${answered.length} replies: the gateway did not name it, so it may have changed`,
    );
  }
  if (stopReason) lines.push(`STOPPED EARLY: ${stopReason}. Later rows are not results.`);
  if (thinking > 0) {
    lines.push(`WARNING: thinking was on in ${thinking} replies; turn it off to compare with PCC`);
  }
  if (rebuilt > 0) {
    lines.push(
      `NOTE: ${rebuilt} replies had a tool call in the model's own format, rewritten as the JSON fm-server asks for`,
    );
  }
  if (empty > 0) {
    lines.push(
      `WARNING: ${empty} replies had no text; see oddReply in summary.json before blaming the model or fm-server`,
    );
  }
  if (cutOff > 0) lines.push(`WARNING: ${cutOff} replies were cut off at the output limit`);
  if (unmeasured > 0) lines.push(`WARNING: token counts are estimated for ${unmeasured} replies`);
  if (broken.length > 0) {
    lines.push(`WARNING: ${broken.length} requests failed for reasons unrelated to the model:`);
    for (const detail of new Set(broken.map((item) => item.detail ?? "unknown"))) {
      lines.push(`  - ${detail}`);
    }
  }
  return { totals, lines, unusable: broken.length };
}

async function eachLine(
  stream: ReadableStream<Uint8Array>,
  handle: (line: string) => void,
): Promise<void> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const bytes of stream) {
    const parts = (rest + decoder.decode(bytes, { stream: true })).split("\n");
    rest = parts.pop() ?? "";
    for (const line of parts) handle(line);
  }
  if (rest) handle(rest);
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (err) {
    // Only this file's own messages are shown, in case another one quotes a secret.
    const known = err instanceof UsageError || (err instanceof Error && err.name === "Error");
    console.error(known ? (err as Error).message : `Stopped: ${(err as Error)?.name ?? "error"}`);
    if (err instanceof Error && "code" in err) console.error(String(err.code));
    process.exitCode = 2;
  }
}
