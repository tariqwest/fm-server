// ============================================================================
// calibrate.ts — Compares a stand-in with real PCC on 40 frozen prompts.
//
//   bun run calibrate:stand-in --help
//
// Nothing is sent to PCC without --send-to-pcc, or to a provider without --yes.
// ============================================================================

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { defaultFmServeSocket } from "fm-serve-anywhere";
import { freezeChanges, freezeId, writeFreeze } from "./calibration-frozen.js";
import { CRITERIA } from "./calibration-grading.js";
import { CALIBRATION_SLOTS, roughTokens } from "./calibration-prompts.js";
import { compareReplies, describeReport } from "./calibration-report.js";
import {
  CalibrationLog,
  STAND_IN_PROMPTS,
  nextSlots,
  openStandInSends,
  pccLog,
  runPcc,
  runStandIn,
} from "./calibration-runs.js";
import {
  type StandInConfig,
  type StandInModel,
  ensureHome,
  loadConfig,
  standInHome,
} from "./config.js";
import { formatTokens, formatUsd } from "./estimate.js";
import { fakeAnswer, startFakePcc } from "./fake-pcc.js";
import { startFakeProvider } from "./fake-provider.js";
import { SpendGuard, costOf } from "./limits.js";
import { createProvider } from "./provider.js";
import { APPROVED_PCC_PROMPTS, PccLedger, describeQuotaReset } from "./recordings.js";
import { summarize } from "./run.js";

const HELP = `Compare a stand-in with real PCC on 40 frozen prompts.

  bun run calibrate:stand-in                      what is done, and the comparison so far
  bun run calibrate:stand-in --target pcc         plan the next batch of real PCC prompts
  bun run calibrate:stand-in --target stand-in    plan the same prompts on a stand-in

Options
  --send-to-pcc        REALLY send to PCC; without it, only show the plan
  --yes                really send to the stand-in's provider
  --max-prompts <n>    send at most n PCC prompts this time
  --model main         main (default) or second, as named in the config
  --runs <n>           stand-in runs, up to ${CRITERIA.standInRuns} (default ${CRITERIA.standInRuns}, needed for a verdict)
  --max-cost <usd>     stop before passing this amount (default 5); needs a price
  --fake               pretend PCC and provider, in a folder of their own
  --freeze             store new hashes; refused once any calibration reply is saved

Running a command again goes on where it stopped.
`;

/** Room for provider retries; every try counts against the cap. */
const SPARE_REQUESTS = 10;
const DEFAULT_MAX_USD = 5;
/** Assumed average reply; most are a short answer or one tool call. */
const REPLY_TOKENS = 200;

class UsageError extends Error {}

function parse(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      help: { type: "boolean", short: "h" },
      target: { type: "string" },
      "send-to-pcc": { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      "max-prompts": { type: "string", default: String(APPROVED_PCC_PROMPTS.perDay) },
      model: { type: "string", default: "main" },
      runs: { type: "string", default: String(CRITERIA.standInRuns) },
      "max-cost": { type: "string" },
      fake: { type: "boolean", default: false },
      freeze: { type: "boolean", default: false },
    },
  });
  const count = (name: string, value: string, most: number) => {
    const number = Number(value);
    if (!Number.isInteger(number) || number < 1 || number > most) {
      throw new UsageError(`--${name} must be a whole number from 1 to ${most}`);
    }
    return number;
  };
  const { target, model } = values;
  if (target !== undefined && target !== "pcc" && target !== "stand-in") {
    throw new UsageError("--target must be pcc or stand-in");
  }
  if (model !== "main" && model !== "second") {
    throw new UsageError("--model must be main or second");
  }
  if (values["send-to-pcc"] && (target !== "pcc" || values.fake)) {
    throw new UsageError("--send-to-pcc only works with --target pcc, and not with --fake");
  }
  const maxCost = values["max-cost"] === undefined ? undefined : Number(values["max-cost"]);
  if (maxCost !== undefined && !(maxCost > 0)) {
    throw new UsageError("--max-cost must be a positive number");
  }
  return {
    ...values,
    target: target as "pcc" | "stand-in" | undefined,
    model: model as "main" | "second",
    maxCost,
    sendToPcc: values["send-to-pcc"],
    maxPrompts: count("max-prompts", values["max-prompts"], APPROVED_PCC_PROMPTS.perDay),
    runs: count("runs", values.runs, CRITERIA.standInRuns),
  };
}

type Args = ReturnType<typeof parse>;

const FAKE_MODEL: StandInModel = { id: "fake", extraBody: {} };
const fakeTokens = async (prompt: string, instructions = "") => roughTokens(prompt + instructions);

/** Another model or other settings is another stand-in, so it gets its own file. */
function standInLog(dir: string, model: StandInModel): CalibrationLog {
  const settings = createHash("sha256").update(JSON.stringify(model.extraBody)).digest("hex");
  const name = `${model.id.replace(/[^A-Za-z0-9.]+/g, "-")}-${settings.slice(0, 6)}`;
  return new CalibrationLog(join(dir, `stand-in-${name}.jsonl`));
}

function chosenModel(args: Args, home: string): { config: StandInConfig; model: StandInModel } {
  if (args.fake)
    return { config: { baseUrl: "", models: { main: FAKE_MODEL } }, model: FAKE_MODEL };
  const config = loadConfig(home);
  const model = config.models[args.model];
  if (!model) throw new UsageError("The config names no second model; add it under models.second");
  return { config, model };
}

function onInterrupt(): () => boolean {
  let stop = false;
  const handler = () => {
    if (!stop) console.log("Stopping after the prompt that is under way.");
    stop = true;
  };
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  return () => stop;
}

// MARK: - Commands

async function pccCommand(args: Args, home: string, dir: string): Promise<number> {
  const ledger = new PccLedger(join(home, "pcc-ledger.txt"));
  const log = pccLog(dir);
  const used = log.usedSlots().size;
  const slots = nextSlots(log, Math.min(args.maxPrompts, ledger.remaining()));
  const label = args.fake ? "FAKE PCC" : "REAL PCC";
  const left = APPROVED_PCC_PROMPTS.total - ledger.used;
  console.log(
    [
      `${label} calibration plan`,
      `  Slots used      ${used} of ${CALIBRATION_SLOTS.length}`,
      `  This run        ${slots.length} prompts${slots[0] ? `, batch-${slots[0].batch}` : ""}, never retried`,
      `  Quota left      ${ledger.remaining()} now (${APPROVED_PCC_PROMPTS.perDay} per day, resets ${describeQuotaReset(ledger.quotaDay())}), ${left} in total`,
      `  Prompts         ${slots.map(({ slot, promptId }) => `${slot} ${promptId}`).join(", ") || "none"}`,
    ].join("\n"),
  );
  if (left < CALIBRATION_SLOTS.length - used) {
    console.log("  WARNING: other runs used approved prompts, so some slots cannot be sent.");
  }
  if (used === CALIBRATION_SLOTS.length) {
    console.log("\nEvery slot has been used.");
    return 0;
  }
  if (slots.length === 0) {
    console.log(
      `\nNothing can be sent now. The daily allowance is full again at ${ledger.fullDayAt().toLocaleString()}.`,
    );
    return 1;
  }
  if (!args.sendToPcc && !args.fake) {
    console.log("\nNothing was sent. Add --send-to-pcc to send these to real PCC.");
    return 0;
  }

  const fake = args.fake ? startFakePcc() : undefined;
  try {
    const { FM_SERVE_ANYWHERE_SERVE_SOCK: _, ...plainEnv } = process.env;
    // A remote endpoint (SSH forward + pcc:bridge) is explicit: honor the
    // socket override only when FM_SERVER_PCC_REMOTE=1 says it is real PCC.
    const remote = process.env.FM_SERVER_PCC_REMOTE?.trim() === "1";
    const version = (command: string, ...rest: string[]) => {
      try {
        return execFileSync(command, rest, { encoding: "utf8", timeout: 10_000 }).trim();
      } catch {
        return "unknown";
      }
    };
    const result = await runPcc({
      home,
      dir,
      upstreamSocket: fake?.socket ?? defaultFmServeSocket(remote ? process.env : plainEnv),
      maxPrompts: args.maxPrompts,
      guard: new SpendGuard(APPROVED_PCC_PROMPTS.perDay),
      system: fake
        ? { macosBuild: "FAKE", fmVersion: "FAKE" }
        : {
            macosBuild: version("sw_vers", "-buildVersion"),
            fmVersion: version("/usr/bin/fm", "--version"),
          },
      countTokens: fake ? fakeTokens : undefined,
      // Fake PCC must never appear in the real usage log (passive experiment).
      usagePath: fake ? null : undefined,
      interrupted: onInterrupt(),
      print: (line) => console.log(`[${label}] ${line}`),
    });
    console.log(`\nSent ${result.sent} prompts to ${label}.`);
    if (result.stopped) console.log(`STOPPED: ${result.stopped}.`);
    return result.stopped ? 1 : 0;
  } finally {
    await fake?.stop();
  }
}

async function standInCommand(args: Args, home: string, dir: string): Promise<number> {
  const { config, model } = chosenModel(args, home);
  const log = standInLog(dir, model);
  const open = openStandInSends(log, args.runs);
  const label = args.fake ? "STAND-IN fake provider" : `STAND-IN ${model.id}, calibration`;
  const tokens = {
    promptTokens: open.reduce(
      (sum, { prompt }) => sum + prompt.messages.reduce((n, m) => n + roughTokens(m.content), 0),
      0,
    ),
    completionTokens: open.length * REPLY_TOKENS,
  };
  const cap = open.length + SPARE_REQUESTS;
  const priced = model.inputPerMTok !== undefined;
  if (!priced && args.maxCost !== undefined) {
    throw new UsageError("--max-cost needs the model's prices in the config");
  }
  const maxUsd = priced ? (args.maxCost ?? DEFAULT_MAX_USD) : undefined;
  const secret = config.apiKeyEnv ? process.env[config.apiKeyEnv]?.trim() : undefined;
  console.log(
    [
      `${label} plan`,
      `  Prompts         ${STAND_IN_PROMPTS.length} in each of ${args.runs} runs, ${open.length} still to send`,
      `  Requests        ${open.length}, at most ${cap} with provider retries`,
      `  Tokens          about ${formatTokens(tokens.promptTokens)} in, ${formatTokens(tokens.completionTokens)} out`,
      `  Estimated cost  ${args.fake ? "none" : formatUsd(costOf(model, tokens))}${maxUsd === undefined ? "" : `, hard stop before passing ${formatUsd(maxUsd)}`}`,
    ].join("\n"),
  );
  if (open.length === 0) return 0;
  if (config.apiKeyEnv && !secret) throw new UsageError(`Set ${config.apiKeyEnv} first`);
  if (!args.yes && !args.fake) {
    console.log("\nNothing was sent. Add --yes to start.");
    return 0;
  }

  const fake = args.fake ? startFakeProvider(fakeAnswer) : undefined;
  if (fake) config.baseUrl = fake.baseUrl;
  try {
    const { requests, stopped } = await runStandIn({
      log,
      label,
      provider: createProvider({ config, model, apiKey: secret }),
      guard: new SpendGuard(cap, maxUsd),
      runs: args.runs,
      countTokens: fake ? fakeTokens : undefined,
      // Fake PCC must never appear in the real usage log (passive experiment).
      usagePath: fake ? null : undefined,
      interrupted: onInterrupt(),
      print: (line) => console.log(`[${label}] ${line}`),
    });
    const { lines, unusable } = summarize(requests, stopped);
    for (const line of lines) console.log(line);
    return stopped || unusable > 0 ? 1 : 0;
  } finally {
    await fake?.stop();
  }
}

async function reportCommand(args: Args, home: string, dir: string): Promise<number> {
  const { model } = chosenModel(args, home);
  const pcc = pccLog(dir);
  const pccReplies = pcc.replies();
  const standIn = standInLog(dir, model).replies();
  console.log(
    `PCC slots used: ${pcc.usedSlots().size} of ${CALIBRATION_SLOTS.length}, ${pccReplies.length} replies.\n` +
      `Stand-in ${model.id}: ${standIn.length} of ${STAND_IN_PROMPTS.length * CRITERIA.standInRuns} replies.\n`,
  );
  if (pccReplies.length === 0 || standIn.length === 0) {
    console.log("There is nothing to compare yet.");
    return 0;
  }
  const report = await compareReplies(pccReplies, standIn);
  for (const line of describeReport(report)) console.log(line);
  return report.verdict === "FAIL" ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  const args = parse(argv);
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  const realHome = standInHome();
  if (args.freeze) {
    if (existsSync(join(realHome, "calibration"))) {
      throw new UsageError("Calibration replies exist, so the frozen set must stay as it is");
    }
    writeFreeze();
    console.log(`Frozen as ${freezeId()}. Commit calibration-frozen.json before sending anything.`);
    return 0;
  }
  const changes = freezeChanges();
  if (changes.length > 0) {
    throw new UsageError(`Not the frozen calibration set. Changed: ${changes.join(", ")}`);
  }

  // Fake replies must never reach the real ledger, recordings, or comparison.
  const home = args.fake ? join(realHome, "fake") : realHome;
  ensureHome(realHome);
  ensureHome(home);
  const dir = join(home, "calibration", freezeId());
  if (args.target === "pcc") return pccCommand(args, home, dir);
  if (args.target === "stand-in") return standInCommand(args, home, dir);
  return reportCommand(args, home, dir);
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (err) {
    // Only this folder's own messages are shown, in case another one quotes a secret.
    const known = err instanceof UsageError || (err instanceof Error && err.name === "Error");
    console.error(known ? (err as Error).message : `Stopped: ${(err as Error)?.name ?? "error"}`);
    process.exitCode = 2;
  }
}
