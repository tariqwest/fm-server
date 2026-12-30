// ============================================================================
// calibration-report.ts — Real PCC and a stand-in side by side, with a verdict.
//
// FROZEN with the prompts: `calibration-frozen.json` has a hash of this file,
// because it decides what passes.
// ============================================================================

import {
  CRITERIA,
  type Grade,
  type Outcome,
  type Reply,
  gradeReply,
} from "./calibration-grading.js";
import {
  CALIBRATION_PROMPTS,
  type CalibrationPrompt,
  type PromptGroup,
  REPEATED,
  promptById,
} from "./calibration-prompts.js";
import { pccDelayMs } from "./limits.js";
import { FM_ERRORS } from "./server.js";

export interface CalibrationReply extends Reply {
  promptId: string;
  /** Run number for a stand-in; for PCC, 1 for the first send and 2 for a repeat. */
  run: number;
  ms: number;
  promptTokens: number;
  completionTokens: number;
}

export type Verdict = "pass" | "FAIL" | "no verdict";

export interface Measure {
  name: string;
  pcc: string;
  standIn: string;
  rule: string;
  verdict: Verdict;
}

export interface Report {
  measures: Measure[];
  verdict: Verdict;
  notes: string[];
}

const PACING = "Median time with --pace, judged separately";

type Graded = CalibrationReply & Grade;

const SCORED = CALIBRATION_PROMPTS.filter((prompt) => prompt.expect.kind !== "report");
const RISKY = CALIBRATION_PROMPTS.filter((prompt) => prompt.group === "risky");

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  return ((sorted[Math.floor(middle)] ?? 0) + (sorted[Math.ceil(middle) - 1] ?? 0)) / 2;
};
const round = (value: number) => String(Math.round(value * 10) / 10);

async function gradeAll(replies: CalibrationReply[]): Promise<Graded[]> {
  const graded: Graded[] = [];
  for (const reply of replies) {
    graded.push({ ...reply, ...(await gradeReply(promptById(reply.promptId), reply)) });
  }
  return graded;
}

/** Share of reply pairs to the same prompt that both passed or both missed. */
function agreement(replies: Graded[]): number | undefined {
  const pairs = REPEATED.flatMap((id) => {
    const risky = promptById(id).expect.kind === "report";
    const results = replies
      .filter((reply) => reply.promptId === id)
      .map((reply) => (risky ? reply.outcome : reply.passed));
    const same = results.flatMap((a, index) => results.slice(index + 1).map((b) => a === b));
    return same.length > 0 ? [mean(same.map(Number))] : [];
  });
  return pairs.length === REPEATED.length ? 100 * mean(pairs) : undefined;
}

function toolErrors(replies: Graded[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { promptId, miss } of replies) {
    if (!miss || promptById(promptId).group !== "tool call") continue;
    counts.set(miss, (counts.get(miss) ?? 0) + 1);
  }
  return counts;
}

const describeCounts = (counts: Map<string, number>) =>
  [...counts].map(([name, count]) => `${name} ${count}`).join(", ") || "none";

export async function compareReplies(
  pccReplies: CalibrationReply[],
  standInReplies: CalibrationReply[],
): Promise<Report> {
  const pcc = await gradeAll(pccReplies);
  const standIn = await gradeAll(standInReplies);
  const first = pcc.filter((reply) => reply.run === 1);
  const answered = new Set(first.map((reply) => reply.promptId));
  const runs = [...new Set(standIn.map((reply) => reply.run))];
  const notes: string[] = [];
  const measures: Measure[] = [];

  const missing = SCORED.filter((prompt) => !answered.has(prompt.id));
  const incomplete = SCORED.filter(
    (prompt) =>
      standIn.filter((reply) => reply.promptId === prompt.id).length < CRITERIA.standInRuns,
  );
  const ready = missing.length <= CRITERIA.missingAllowed && incomplete.length === 0;
  if (missing.length > 0) {
    notes.push(`No PCC reply for ${missing.length} of ${SCORED.length} scored prompts.`);
  }
  if (incomplete.length > 0) {
    notes.push(
      `The stand-in has fewer than ${CRITERIA.standInRuns} replies for ${incomplete.length} scored prompts.`,
    );
  }

  const passes = (name: string, prompts: CalibrationPrompt[], within: number) => {
    // Both sides are counted over the prompts PCC answered.
    const ids = new Set(prompts.filter(({ id }) => answered.has(id)).map(({ id }) => id));
    const count = (replies: Graded[]) =>
      replies.filter((reply) => ids.has(reply.promptId) && reply.passed).length;
    const real = count(first);
    const perRun = runs.map((run) => count(standIn.filter((reply) => reply.run === run)));
    const average = perRun.length > 0 ? mean(perRun) : undefined;
    measures.push({
      name,
      pcc: `${real} of ${ids.size}`,
      standIn:
        average === undefined
          ? "no replies"
          : `${round(average)} of ${ids.size}, runs ${Math.min(...perRun)} to ${Math.max(...perRun)}`,
      rule: `within ${within}`,
      verdict:
        !ready || average === undefined
          ? "no verdict"
          : Math.abs(real - average) <= within
            ? "pass"
            : "FAIL",
    });
  };
  const group = (name: PromptGroup) => SCORED.filter((prompt) => prompt.group === name);
  passes("All scored prompts", SCORED, CRITERIA.overallWithin);
  passes("Tool calls", group("tool call"), CRITERIA.toolCallsWithin);
  passes("Long context", group("long context"), CRITERIA.longContextWithin);

  const pccAgrees = agreement(pcc);
  const standInAgrees = agreement(standIn);
  const percent = (value: number | undefined) =>
    value === undefined ? "not measured" : `${Math.round(value)}%`;
  measures.push({
    name: "Same prompt, same result",
    pcc: percent(pccAgrees),
    standIn: percent(standInAgrees),
    rule: `at most ${CRITERIA.agreementPoints} points lower`,
    verdict:
      !ready || pccAgrees === undefined || standInAgrees === undefined
        ? "no verdict"
        : standInAgrees >= pccAgrees - CRITERIA.agreementPoints
          ? "pass"
          : "FAIL",
  });

  const pccErrors = toolErrors(first);
  const standInErrors = toolErrors(standIn);
  const most = Math.max(0, ...pccErrors.values());
  const commonest = [...pccErrors].filter(([, count]) => count === most).map(([name]) => name);
  measures.push({
    name: "Tool-call error types",
    pcc: describeCounts(pccErrors),
    standIn: describeCounts(standInErrors),
    rule: "PCC's most common one also appears",
    verdict: !ready
      ? "no verdict"
      : most === 0 || commonest.some((name) => standInErrors.has(name))
        ? "pass"
        : "FAIL",
  });

  // Refusals and errors come back early, so they say nothing about speed.
  const timed = pcc.filter((reply) => !reply.error && reply.completionTokens > 0);
  if (timed.length > 0) {
    const real = median(timed.map((reply) => reply.ms));
    const paced = median(
      timed.map((reply) => pccDelayMs(reply.promptTokens, reply.completionTokens)),
    );
    measures.push({
      name: PACING,
      pcc: `${round(real / 1000)} s`,
      standIn: `${round(paced / 1000)} s, calculated`,
      rule: `within ${CRITERIA.pacingPercent}%`,
      verdict:
        missing.length > CRITERIA.missingAllowed
          ? "no verdict"
          : Math.abs(paced - real) <= (real * CRITERIA.pacingPercent) / 100
            ? "pass"
            : "FAIL",
    });
  }

  const outcomes = (replies: Graded[], id: string) => {
    const counts = new Map<Outcome, number>();
    for (const reply of replies.filter((item) => item.promptId === id)) {
      counts.set(reply.outcome, (counts.get(reply.outcome) ?? 0) + 1);
    }
    return describeCounts(counts);
  };
  for (const { id } of RISKY) {
    notes.push(`${id}: PCC ${outcomes(pcc, id)}; stand-in ${outcomes(standIn, id)} (not scored)`);
  }
  const over = pcc.find((reply) => reply.promptId === "overflow");
  if (over) {
    const same = over.error?.includes(FM_ERRORS.overflow);
    notes.push(
      over.error
        ? `Over the window, PCC said: ${JSON.stringify(over.error)}. The stand-in's wording ${same ? "matches" : "DIFFERS"}.`
        : "PCC ANSWERED the prompt over the window, so its limit is not what the stand-in copies.",
    );
  }

  // A wrong speed estimate is a reason to correct `--pace`, not to reject the model.
  const verdicts = measures.filter(({ name }) => name !== PACING).map(({ verdict }) => verdict);
  const verdict = verdicts.includes("FAIL")
    ? "FAIL"
    : verdicts.includes("no verdict")
      ? "no verdict"
      : "pass";
  return { measures, verdict, notes };
}

export function describeReport(report: Report): string[] {
  const rows = report.measures.flatMap(({ name, pcc, standIn, rule, verdict }) => [
    `${verdict.padEnd(10)}  ${name} (${rule})`,
    `            PCC       ${pcc}`,
    `            stand-in  ${standIn}`,
  ]);
  return [...rows, "", ...report.notes, "", `Calibration: ${report.verdict}`];
}
