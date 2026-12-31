// ============================================================================
// calibration-frozen.ts — Proof that prompts and pass criteria were fixed first.
//
// The hashes are committed before any PCC reply exists. Sending stops when the
// prompts, their order, the criteria, or the grading code no longer match, and
// results are filed under the freeze they belong to.
// ============================================================================

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CRITERIA } from "./calibration-grading.js";
import { CALIBRATION_PROMPTS, CALIBRATION_SLOTS } from "./calibration-prompts.js";

const FROZEN_FILE = fileURLToPath(new URL("./calibration-frozen.json", import.meta.url));
const GRADING_FILES = ["grading", "report"].map((name) =>
  fileURLToPath(new URL(`./calibration-${name}.ts`, import.meta.url)),
);

export interface Freeze {
  prompts: Record<string, string>;
  order: string;
  grading: string;
  criteria: typeof CRITERIA;
}

const sha256 = (content: string) => createHash("sha256").update(content).digest("hex");

/**
 * The committed `order` hash was taken while each slot's batch field was
 * named `day`. Re-serialize with that legacy key so the hash, the freeze id
 * and the saved batch-1 replies folder stay unchanged after the batch rename.
 */
function frozenOrderSnapshot(): string {
  return JSON.stringify(
    CALIBRATION_SLOTS.map(({ slot, batch, promptId, repeat }) => ({
      slot,
      day: batch,
      promptId,
      repeat,
    })),
  );
}

export function currentFreeze(): Freeze {
  return {
    prompts: Object.fromEntries(
      CALIBRATION_PROMPTS.map((prompt) => [prompt.id, sha256(JSON.stringify(prompt))]),
    ),
    order: sha256(frozenOrderSnapshot()),
    grading: sha256(GRADING_FILES.map((path) => readFileSync(path, "utf8")).join("\n")),
    criteria: CRITERIA,
  };
}

/** What differs from the frozen set; empty when nothing does. */
export function freezeChanges(): string[] {
  if (!existsSync(FROZEN_FILE)) return ["nothing is frozen yet"];
  const frozen = JSON.parse(readFileSync(FROZEN_FILE, "utf8")) as Freeze;
  const now = currentFreeze();
  const ids = new Set([...Object.keys(frozen.prompts), ...Object.keys(now.prompts)]);
  return [
    ...[...ids].filter((id) => frozen.prompts[id] !== now.prompts[id]).map((id) => `prompt ${id}`),
    ...(frozen.order === now.order ? [] : ["the sending order"]),
    ...(frozen.grading === now.grading ? [] : ["the grading code"]),
    ...(JSON.stringify(frozen.criteria) === JSON.stringify(now.criteria) ? [] : ["the criteria"]),
  ];
}

/** Short name of the current freeze, for the results folder. */
export function freezeId(): string {
  return sha256(JSON.stringify(currentFreeze())).slice(0, 12);
}

export function writeFreeze(): void {
  writeFileSync(FROZEN_FILE, `${JSON.stringify(currentFreeze(), null, 2)}\n`);
}
