// ============================================================================
// spread.ts — How much the same scorecard moves when nothing changed.
//
// Reads the rows the scorecards print, so the eval harness needs no edits, and
// lines up repeated runs. The range is what a real change has to exceed.
// ============================================================================

export interface Score {
  passed: number;
  of: number;
}

/** Scores by row name. Interrupted and errored rows are left out: they are not scores. */
export type RunScores = Map<string, Score>;

const CONTEXT_ROW = /^(\S+)\s+(off|lite|filler|virtualize)\s+(yes|no|known)\s+\d+\s/;
const AGENT_ROW = /^(\S+)\s+((?:none|compact|virtualize)\/\w+)\s+(\d+)\/(\d+)\s/;

export function readRow(line: string): [string, Score] | undefined {
  const context = CONTEXT_ROW.exec(line);
  if (context) {
    return [`${context[1]} ${context[2]}`, { passed: context[3] === "yes" ? 1 : 0, of: 1 }];
  }
  const agent = AGENT_ROW.exec(line);
  if (agent) return [`${agent[1]} ${agent[2]}`, { passed: Number(agent[3]), of: Number(agent[4]) }];
  return undefined;
}

export interface SpreadRow {
  name: string;
  /** One entry per run; undefined where that run has no score. */
  scores: Array<Score | undefined>;
  low: number;
  high: number;
}

function compare(name: string, scores: Array<Score | undefined>): SpreadRow {
  const passed = scores.flatMap((score) => (score ? [score.passed] : []));
  return { name, scores, low: Math.min(...passed), high: Math.max(...passed) };
}

export function rowSpread(runs: RunScores[]): SpreadRow[] {
  const names = [...new Set(runs.flatMap((run) => [...run.keys()]))];
  return names.map((name) =>
    compare(
      name,
      runs.map((run) => run.get(name)),
    ),
  );
}

/** Totals per strategy, over the rows every run scored, so a missing row is not a drop. */
export function modeSpread(rows: SpreadRow[]): SpreadRow[] {
  const complete = rows.filter((row) => row.scores.every(Boolean));
  const modeOf = (row: SpreadRow) => row.name.split(" ")[1] ?? "";
  return [...new Set(complete.map(modeOf))].map((mode) => {
    const members = complete.filter((row) => modeOf(row) === mode);
    const runCount = members[0]?.scores.length ?? 0;
    const totals = Array.from({ length: runCount }, (_, run) => ({
      passed: members.reduce((sum, row) => sum + (row.scores[run]?.passed ?? 0), 0),
      of: members.reduce((sum, row) => sum + (row.scores[run]?.of ?? 0), 0),
    }));
    return compare(mode, totals);
  });
}

export function describeSpread(runs: RunScores[]): string[] {
  const rows = rowSpread(runs);
  if (rows.length === 0) return ["", "No row was scored."];
  if (runs.length === 1) {
    return [
      "",
      "One run only: a difference from another run may come from the host or from chance.",
      "Use --repeat 3 to see how much the scores move by themselves.",
    ];
  }
  const cell = (score: Score | undefined) => (score ? `${score.passed}/${score.of}` : "-");
  const line = (row: SpreadRow) =>
    `${row.name.padEnd(42)}${row.scores.map((score) => cell(score).padStart(8)).join("")}   ${
      row.high === row.low ? "same" : `${row.low} to ${row.high}`
    }`;
  const moved = rows.filter((row) => row.high !== row.low).length;
  const partial = rows.filter((row) => !row.scores.every(Boolean)).length;
  return [
    "",
    `Spread over ${runs.length} runs of the same code`,
    `${"row".padEnd(42)}${runs.map((_, index) => `run ${index + 1}`.padStart(8)).join("")}   range`,
    ...rows.map(line),
    "",
    "Totals per strategy",
    ...modeSpread(rows).map(line),
    "",
    `${moved} of ${rows.length} rows moved with no change in fm-server.`,
    "Read a later difference inside these ranges as noise, not as a product change.",
    ...(partial > 0 ? [`${partial} rows lack a score in some run and are not in the totals.`] : []),
  ];
}
