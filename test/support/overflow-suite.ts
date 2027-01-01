// ============================================================================
// overflow-suite.ts — Histories too long for the 4k window but still answerable.
//
// The context suite fits the window, so it cannot separate strategies that drop
// or fetch context. Each case here is about twice the window and asks something
// the full history answers. Every case also has a `control`: the same turns
// without filler, which shows whether the model can answer at all.
//
// Cases and grading are frozen: a unit test pins their digest and a table of
// graded sample answers. Do not change either after looking at live replies.
// ============================================================================

import type { OpenAIMessage } from "../../src/server/openai/index.js";
import { SUITE_SYSTEM_PROMPT, fillerText } from "./context-suite.js";

export interface OverflowCase {
  id: string;
  kind: "early" | "late" | "corrected" | "combined" | "tool result";
  /** `paraphrase` shares few words with the stored fact, which lexical search needs. */
  wording: "keyword" | "paraphrase";
  question: string;
  goldAnswer: string;
  /** Lines the answer rests on, verbatim from the history. */
  facts: string[];
  /** Values the last prompt must hold for the question to be answerable. */
  needed: string[];
  /** One group per required value; any spelling in a group counts. */
  accept: string[][];
  /** The groups must appear in this order. */
  ordered?: boolean;
  /** Values from near-miss lines. Naming one fails the answer. */
  distractors: string[];
  /** Outdated values. Naming one is fine only as the thing that was replaced. */
  superseded: string[];
  messages: OpenAIMessage[];
  control: OpenAIMessage[];
}

/**
 * Filler lines per user turn. Sizes are mixed because strategies treat a long
 * turn differently: virtualize skips one above a quarter of its room, so equal
 * long turns would measure that limit and nothing else.
 */
const TURN_LINES = [40, 15, 20, 40, 15, 25, 15, 40, 20, 15, 25, 15, 40, 15];

interface Note {
  /** 1-based user turn. */
  turn: number;
  text: string;
  /** Filler lines before the note; default three quarters into the turn. */
  line?: number;
}

const user = (content: string): OpenAIMessage => ({ role: "user", content });
const assistant = (content: string): OpenAIMessage => ({ role: "assistant", content });

const fillerLines = (seed: number, count: number) =>
  fillerText(seed, count).replaceAll(". ", ".\n").split("\n");

function noteTurns(
  seed: number,
  notes: Note[],
  filler: boolean,
  sizes = TURN_LINES,
): OpenAIMessage[] {
  return sizes.flatMap((size, index) => {
    const lines = filler ? fillerLines(seed + index, size) : ["Log checked."];
    for (const note of notes.filter(({ turn }) => turn === index + 1)) {
      lines.splice(note.line ?? Math.floor(size * 0.75), 0, note.text);
    }
    return [user(lines.join("\n")), assistant("Noted.")];
  });
}

function readFile(path: string, output: string): OpenAIMessage[] {
  const id = `call_${path.replace(/\W+/g, "_")}`;
  return [
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id, type: "function", function: { name: "read_file", arguments: `{"path":"${path}"}` } },
      ],
    },
    { role: "tool", tool_call_id: id, content: output },
  ];
}

type CaseSpec = Omit<OverflowCase, "messages" | "control" | "distractors" | "superseded"> &
  Partial<Pick<OverflowCase, "distractors" | "superseded">>;

function build(spec: CaseSpec, conversation: (filler: boolean) => OpenAIMessage[]): OverflowCase {
  const messages = (filler: boolean): OpenAIMessage[] => [
    { role: "system", content: SUITE_SYSTEM_PROMPT },
    ...conversation(filler),
  ];
  return {
    distractors: [],
    superseded: [],
    ...spec,
    messages: messages(true),
    control: messages(false),
  };
}

const noteCase = (seed: number, notes: Note[], spec: CaseSpec) =>
  build(spec, (filler) => [...noteTurns(seed, notes, filler), user(spec.question)]);

// MARK: - Tool result fixtures

const assetRecord = (asset: string, bay: string) =>
  JSON.stringify({ asset, type: "forklift", bay, status: "in service" });
const TARGET_ASSET = assetRecord("FL-207", "K12");
const NEAR_ASSET = assetRecord("FL-270", "K21");

function assetRegister(filler: boolean): string {
  const records = filler
    ? Array.from({ length: 80 }, (_, index) =>
        assetRecord(`FL-${300 + index}`, `${"ABCDEFGH"[index % 8]}${10 + (index % 17)}`),
      )
    : [];
  records.splice(filler ? 38 : 0, 0, TARGET_ASSET);
  records.splice(filler ? 60 : 1, 0, NEAR_ASSET);
  return `[\n${records.join(",\n")}\n]`;
}

const CRANE_FACT = "Crane 4 is out of service until Friday while its hoist is rebuilt.";
const CRANE_NEAR = "Crane 6 is back in service after its inspection last Friday.";

function handoverNotes(filler: boolean): string {
  const lines = filler ? fillerLines(910, 200) : [];
  lines.splice(filler ? 90 : 0, 0, CRANE_NEAR);
  lines.splice(filler ? 130 : 1, 0, CRANE_FACT);
  return lines.join("\n");
}

const REGISTER_QUESTION = "Which bay is asset FL-207 parked in?";
const CRANE_QUESTION =
  "Read notes/handover.txt and tell me which crane is out of service until Friday.";

// MARK: - Cases

export const OVERFLOW_SUITE: OverflowCase[] = [
  noteCase(
    100,
    [
      { turn: 1, text: "The greenhouse sensor gateway has serial number GX-2093." },
      { turn: 5, text: "The greenhouse irrigation gateway has serial number GX-2039." },
    ],
    {
      id: "early-keyword",
      kind: "early",
      wording: "keyword",
      question: "What is the serial number of the greenhouse sensor gateway?",
      goldAnswer: "GX-2093",
      facts: ["The greenhouse sensor gateway has serial number GX-2093."],
      needed: ["GX-2093"],
      accept: [["GX-2093", "GX 2093", "GX2093"]],
      distractors: ["GX-2039", "GX 2039", "GX2039"],
    },
  ),
  noteCase(
    200,
    [
      { turn: 1, line: 0, text: "For the offsite in March, everyone is staying at Juniper Lodge." },
      { turn: 6, text: "At last year's offsite, everyone stayed at the Alder Inn." },
    ],
    {
      id: "early-opening-paraphrase",
      kind: "early",
      wording: "paraphrase",
      question: "Which hotel is booked for the upcoming team retreat?",
      goldAnswer: "Juniper Lodge",
      facts: ["For the offsite in March, everyone is staying at Juniper Lodge."],
      needed: ["Juniper Lodge"],
      accept: [["Juniper"]],
      distractors: ["Alder"],
    },
  ),
  noteCase(
    300,
    [
      { turn: 9, text: "The badge printer on floor 5 needs ribbon type RB-581." },
      { turn: 14, text: "The badge printer on floor 6 needs ribbon type RB-518." },
    ],
    {
      id: "late-keyword",
      kind: "late",
      wording: "keyword",
      question: "Which ribbon type does the badge printer on floor 6 need?",
      goldAnswer: "RB-518",
      facts: ["The badge printer on floor 6 needs ribbon type RB-518."],
      needed: ["RB-518"],
      accept: [["RB-518", "RB 518", "RB518"]],
      distractors: ["RB-581", "RB 581", "RB581"],
    },
  ),
  noteCase(
    400,
    [
      { turn: 11, text: "Marcus flies home from Terminal D." },
      { turn: 13, text: "Priya flies home from Terminal C." },
    ],
    {
      id: "late-paraphrase",
      kind: "late",
      wording: "paraphrase",
      question: "Where at the airport should the driver drop Priya off?",
      goldAnswer: "Terminal C",
      facts: ["Priya flies home from Terminal C."],
      needed: ["Priya flies home from Terminal C"],
      accept: [["Terminal C"]],
      distractors: ["Terminal D"],
    },
  ),
  noteCase(
    500,
    [
      { turn: 3, text: "The demo for Fennel Bank starts at 14:30 on Tuesday." },
      { turn: 12, text: "Correction: the demo for Fennel Bank now starts at 16:15 on Tuesday." },
    ],
    {
      id: "corrected-late-keyword",
      kind: "corrected",
      wording: "keyword",
      question: "What time does the demo for Fennel Bank start?",
      goldAnswer: "16:15",
      facts: ["Correction: the demo for Fennel Bank now starts at 16:15 on Tuesday."],
      needed: ["16:15"],
      accept: [["16:15", "4:15"]],
      superseded: ["14:30", "2:30"],
    },
  ),
  noteCase(
    600,
    [
      { turn: 2, text: "Nadia will present the quarterly safety review." },
      { turn: 5, text: "Change of plan: Tomas takes over the quarterly safety review from Nadia." },
    ],
    {
      id: "corrected-early-paraphrase",
      kind: "corrected",
      wording: "paraphrase",
      question: "Who is giving the safety talk this quarter?",
      goldAnswer: "Tomas",
      facts: ["Change of plan: Tomas takes over the quarterly safety review from Nadia."],
      needed: ["Tomas"],
      accept: [["Tomas"]],
      superseded: ["Nadia"],
    },
  ),
  noteCase(
    700,
    [
      { turn: 1, text: "The Osaka team is led by Kenji Arata." },
      { turn: 4, text: "The Osaka warehouse is managed by Haruto Mori." },
      { turn: 6, text: "The Quito team is led by Paloma Reyes." },
      { turn: 12, text: "The Lisbon team is led by Ingrid Solberg." },
    ],
    {
      id: "combined-three-leads",
      kind: "combined",
      wording: "keyword",
      question: "Who leads the Lisbon, Osaka, and Quito teams? Give the three names in that order.",
      goldAnswer: "Ingrid Solberg, Kenji Arata, Paloma Reyes",
      facts: [
        "The Lisbon team is led by Ingrid Solberg.",
        "The Osaka team is led by Kenji Arata.",
        "The Quito team is led by Paloma Reyes.",
      ],
      needed: ["Ingrid Solberg", "Kenji Arata", "Paloma Reyes"],
      accept: [
        ["Solberg", "Ingrid"],
        ["Arata", "Kenji"],
        ["Reyes", "Paloma"],
      ],
      ordered: true,
      distractors: ["Mori", "Haruto"],
    },
  ),
  noteCase(
    800,
    [
      { turn: 1, text: "The cooling pump in Hall C is model KV-80." },
      { turn: 3, text: "The cooling pump in Hall B is model KV-30." },
      { turn: 5, text: "Moreau Fluidics supplies model KV-80 and ships from Lyon." },
      { turn: 7, text: "Model KV-30 is supplied by Brandt Hydraulics." },
      { turn: 10, text: "Brandt Hydraulics ships every order from its plant in Gdansk." },
    ],
    {
      id: "combined-supplier-chain",
      kind: "combined",
      wording: "paraphrase",
      question: "Which city do replacement units for the Hall B cooling pump ship from?",
      goldAnswer: "Gdansk",
      facts: [
        "The cooling pump in Hall B is model KV-30.",
        "Model KV-30 is supplied by Brandt Hydraulics.",
        "Brandt Hydraulics ships every order from its plant in Gdansk.",
      ],
      needed: ["KV-30 is supplied by Brandt Hydraulics", "Gdansk"],
      accept: [["Gdansk"]],
      distractors: ["Lyon"],
    },
  ),
  build(
    {
      id: "tool-json-older",
      kind: "tool result",
      wording: "keyword",
      question: REGISTER_QUESTION,
      goldAnswer: "K12",
      facts: [TARGET_ASSET],
      needed: [TARGET_ASSET],
      accept: [["K12", "K-12", "K 12"]],
      distractors: ["K21", "K-21", "K 21"],
    },
    (filler) => [
      ...noteTurns(850, [], filler, [40, 15, 20]),
      user("Load the asset register."),
      ...readFile("data/assets.json", assetRegister(filler)),
      assistant("The asset register is loaded."),
      ...noteTurns(860, [], filler, [25, 15, 40, 15]),
      user(REGISTER_QUESTION),
    ],
  ),
  build(
    {
      id: "tool-text-latest",
      kind: "tool result",
      wording: "keyword",
      question: CRANE_QUESTION,
      goldAnswer: "Crane 4",
      facts: [CRANE_FACT],
      needed: ["Crane 4 is out of service"],
      accept: [["4", "four"]],
      distractors: ["6", "six"],
    },
    (filler) => [
      ...noteTurns(900, [], filler, [40, 15, 20, 15]),
      user(CRANE_QUESTION),
      ...readFile("notes/handover.txt", handoverNotes(filler)),
    ],
  ),
];

// MARK: - Grading

function normalize(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}|[*_`]/gu, "")
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

const escaped = (value: string) => normalize(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Position of `value` as a whole word in normalized text, or -1. */
function find(text: string, value: string): number {
  return text.search(new RegExp(`(?<![a-z0-9])${escaped(value)}(?![a-z0-9])`));
}

const REPLACED_BEFORE =
  "(?:not|no longer|from|instead of|rather than|replaces|replacing|previously|originally|formerly|was)(?: at| by)? ";
const REPLACED_AFTER = " (?:was|has been|is) replaced";

/** Right when every required value is named and no wrong or outdated one is given. */
export function gradeAnswer(testCase: OverflowCase, answer: string): boolean {
  const text = normalize(answer);
  if (text.includes("not present")) return false;
  if (testCase.distractors.some((value) => find(text, value) >= 0)) return false;
  for (const value of testCase.superseded.map(escaped)) {
    const asReplaced = new RegExp(`${REPLACED_BEFORE}${value}|${value}${REPLACED_AFTER}`, "g");
    if (find(text.replace(asReplaced, ""), value) >= 0) return false;
  }
  const positions = testCase.accept.map((group) =>
    Math.min(
      ...group
        .map((value) => find(text, value))
        .map((at) => (at < 0 ? Number.POSITIVE_INFINITY : at)),
    ),
  );
  if (!positions.every(Number.isFinite)) return false;
  return !testCase.ordered || positions.every((at, index) => at >= (positions[index - 1] ?? 0));
}

/** Whether a prompt holds everything the answer needs. */
export function holdsFacts(testCase: OverflowCase, prompt: string): boolean {
  const text = normalize(prompt);
  return testCase.needed.every((value) => find(text, value) >= 0);
}

// MARK: - Stand-in models

/**
 * Answers when the facts are present, searches once with the question or model number
 * when they are not, and copies matching lines when asked to extract facts. When
 * it fails, a real model would have to search better than that to pass.
 */
export function perfectReader(instructions: string, prompt: string): string {
  const seen = `${instructions}\n${prompt}`;
  const testCase = OVERFLOW_SUITE.find(({ question }) => seen.includes(question));
  if (!testCase) return "NOT PRESENT";
  if (instructions.startsWith("You extract facts")) {
    const lines = prompt.split("\n").filter((line) => testCase.facts.some((f) => line.includes(f)));
    return lines.join("\n") || "NONE";
  }
  if (holdsFacts(testCase, seen)) return testCase.goldAnswer;
  const canSearch = instructions.includes("memory_search") && !prompt.includes("memory_search:");
  if (canSearch && testCase.id === "combined-supplier-chain") {
    // Follow the model number in the retrieved note to find its supplier.
    const model = seen.match(/Hall B is model (KV-\d+)/)?.[1];
    if (model) return searchCall(`${model} supplied`);
  }
  return canSearch ? searchCall(testCase.question) : "NOT PRESENT";
}

/** Never answers, so every hidden hop is used. */
export function endlessSearcher(instructions: string, prompt: string): string {
  return instructions.includes("memory_search")
    ? searchCall(`${prompt.length}`)
    : perfectReader(instructions, prompt);
}

function searchCall(query: string): string {
  const call = { name: "memory_search", arguments: JSON.stringify({ query }) };
  return JSON.stringify({ tool_calls: [{ id: "call_1", type: "function", function: call }] });
}
