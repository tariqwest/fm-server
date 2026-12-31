// ============================================================================
// pcc-usage-report.ts — Prints the passive PCC quota-limit experiment report
// from `.stand-in/pcc-usage.jsonl` (read-only; sends nothing).
//
//   bun run pcc:usage            human summary
//   bun run pcc:usage --json     the raw UsageSummary as JSON
// ============================================================================

import { readPccUsage, summarizeUsage, describeUsage, summarizeByDevice, describeUsageByDevice } from "./pcc-usage.js";

if (import.meta.main) {
  const entries = readPccUsage();
  if (entries.length === 0) {
    console.log(
      "No real PCC sends logged yet (.stand-in/pcc-usage.jsonl is missing or empty). The experiment starts with the next live run on a build that includes the usage log.",
    );
  } else {
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify({ devices: summarizeByDevice(entries), summary: summarizeUsage(entries) }, null, 2));
    } else {
      console.log(describeUsageByDevice(entries));
      console.log(
        `\nLog: ${entries.length} entries, first ${entries[0]?.at}, last ${entries.at(-1)?.at}. Method and history: afm-context-virtualization/docs/pcc-quota-experiment.md`,
      );
    }
  }
}