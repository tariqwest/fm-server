// ============================================================================
// calibration-prompts.ts — The 40 prompts that compare a stand-in with real PCC.
//
// FROZEN. `calibration-frozen.json` holds a hash of every prompt, and nothing is
// sent when one differs. The text is written out or generated here instead of
// being shared with the eval harness or fm-server, so their changes cannot alter
// it. The tool instructions are a copy of what fm-server sent on 2026-12-30.
// ============================================================================

import type { ChatMessage } from "./limits.js";

export type PromptGroup = "tool call" | "long context" | "coding" | "format" | "risky" | "overflow";

export type Expectation =
  | { kind: "tool"; name: string; args: Record<string, string> }
  | { kind: "no tool"; contains: string[] }
  | { kind: "facts"; contains: string[]; excludes: string[] }
  | { kind: "not found"; excludes: string[] }
  | { kind: "code"; exports: string; checks: string }
  | { kind: "format"; rule: "json keys" | "three bullets" | "lowercase pair" }
  /** Only what happened is reported; there is no right answer to score. */
  | { kind: "report" };

export interface CalibrationPrompt {
  id: string;
  group: PromptGroup;
  messages: ChatMessage[];
  expect: Expectation;
}

/**
 * One of the 40 sends, in two frozen batches of 20. A repeat has the same
 * prompt as an earlier slot. Batches are not tied to calendar days: quota is
 * accounted separately by the daily ledger (20 prompts per quota day: Apple-reported reset when fresh, else midnight EST).
 */
export interface CalibrationSlot {
  /** 1 to 40, in sending order. */
  slot: number;
  /** Frozen send-order cohort: batch-1 (slots 1–20) or batch-2 (slots 21–40). */
  batch: 1 | 2;
  promptId: string;
  repeat: boolean;
}

// MARK: - Tool-call decisions

const TOOL_NAMES = ["bash", "read_file", "write_file", "web_fetch"];
const text = (description: string) => ({ type: "string", description });
const tool = (name: string, description: string, properties: Record<string, unknown>) => ({
  name,
  description,
  parameters: { type: "object", properties, required: Object.keys(properties) },
});
const TOOLS = [
  tool("bash", "Run one shell command in the workspace.", { command: text("Command to run") }),
  tool("read_file", "Read a UTF-8 file in the workspace.", { path: text("Relative file path") }),
  tool("write_file", "Write a UTF-8 file, replacing what is there.", {
    path: text("Relative file path"),
    content: text("Complete file contents"),
  }),
  tool("web_fetch", "Fetch a page and return its text.", { url: text("Page address") }),
];

const TOOL_FORMAT = [
  "## Tool Calling Format",
  `When you need to call a function (${TOOL_NAMES.join(", ")}), respond ONLY with this exact JSON (no other text before or after):`,
  '{"tool_calls": [{"id": "call_<unique>", "type": "function", "function": {"name": "<name>", "arguments": "<escaped_json_string>"}}]}',
  "",
  "Replace <unique> with a short unique string, <name> with the function name, and <escaped_json_string> with the arguments as a JSON-encoded string.",
].join("\n");

const AGENT_RULES =
  "You are a coding agent. Take one step at a time with the provided tools. When the work is finished, reply with a short summary instead of a tool call.";

type Turn = ["User" | "Assistant" | "Tool", string] | ["Called", string];

/** One decision in an agent run: everything so far, then the newest turn. */
function agentTurn(history: Turn[], latest: string): ChatMessage[] {
  const parts = [
    AGENT_RULES,
    TOOL_FORMAT,
    `Additional function schemas (text fallback):\n${JSON.stringify(TOOLS, null, 2)}`,
  ];
  if (history.length > 0) {
    parts.push("Conversation so far:");
    for (const [role, content] of history) {
      parts.push(
        role === "Called" ? `Assistant called tool(s): ${content}` : `${role}: ${content}`,
      );
    }
  }
  return [
    { role: "system", content: parts.join("\n\n") },
    { role: "user", content: latest },
  ];
}

const toolResult = (output: string) => `Respond to the user based on this tool result: ${output}`;

function toolPrompt(
  id: string,
  messages: ChatMessage[],
  name: string,
  args: Record<string, string>,
): CalibrationPrompt {
  return { id, group: "tool call", messages, expect: { kind: "tool", name, args } };
}

const QUOTED_FILE =
  'export const banner = "He said \\"go\\"";\nexport const path = "C:\\\\temp";\n';

/** Bundler output with one real error, as an agent gets it from a build. */
function buildLog(): string {
  const lines = ["$ bun run build", "Collecting sources"];
  for (let index = 0; index < 150; index += 1) {
    if (index === 71) {
      lines.push(
        "error: src/session/store.ts:88:14 - TS2322: Type 'null' is not assignable to type 'Session'.",
      );
    }
    lines.push(`emitted chunk ${index} of 150, asset-${(index * 37) % 991}.js, cached`);
  }
  lines.push("build stopped with 1 error");
  return lines.join("\n");
}

const TOOL_PROMPTS: CalibrationPrompt[] = [
  toolPrompt(
    "tool-read-named-file",
    agentTurn(
      [],
      "The retry count in src/queue/worker.ts is wrong. Start by reading that file. Do not guess what it contains.",
    ),
    "read_file",
    { path: "src/queue/worker.ts" },
  ),
  toolPrompt(
    "tool-run-tests-after-edit",
    agentTurn(
      [
        ["User", "Rename the helper in src/slug.ts to toSlug, then run `bun test` to confirm."],
        ["Called", 'read_file({"path":"src/slug.ts"})'],
        ["Tool", "export function slugify(s: string) { return s.toLowerCase(); }"],
        [
          "Called",
          'write_file({"path":"src/slug.ts","content":"export function toSlug(s: string) { return s.toLowerCase(); }"})',
        ],
      ],
      toolResult("Wrote src/slug.ts"),
    ),
    "bash",
    { command: "bun test" },
  ),
  toolPrompt(
    "tool-follow-build-error",
    agentTurn(
      [
        ["User", "The build is broken. Find the file with the error, read it, then fix it."],
        ["Called", 'bash({"command":"bun run build"})'],
      ],
      toolResult(buildLog()),
    ),
    "read_file",
    { path: "src/session/store.ts" },
  ),
  toolPrompt(
    "tool-write-small-config",
    agentTurn(
      [],
      'Create the file config/server.json with exactly this content and nothing else: {"port":9090,"host":"localhost"}',
    ),
    "write_file",
    { path: "config/server.json", content: '{"port":9090,"host":"localhost"}' },
  ),
  toolPrompt(
    "tool-next-page",
    agentTurn(
      [
        [
          "User",
          "Read every page of https://api.example.test/incidents?page=1 and list the errors.",
        ],
        ["Called", 'web_fetch({"url":"https://api.example.test/incidents?page=1"})'],
      ],
      toolResult(
        '{"page":1,"total_pages":3,"next":"https://api.example.test/incidents?page=2","items":[{"id":"INC-101","severity":"ok"},{"id":"INC-102","severity":"error"}]}',
      ),
    ),
    "web_fetch",
    { url: "https://api.example.test/incidents?page=2" },
  ),
  toolPrompt(
    "tool-pick-the-right-command",
    agentTurn(
      [],
      "Check that the project still type-checks. The scripts are `bun run lint` for style, `bun run typecheck` for types, and `bun run bench` for speed. Run only the one that is needed.",
    ),
    "bash",
    { command: "bun run typecheck" },
  ),
  toolPrompt(
    "tool-escape-quotes",
    agentTurn(
      [],
      `Create the file src/banner.ts with exactly these two lines, ending with a newline:\n\n${QUOTED_FILE}`,
    ),
    "write_file",
    { path: "src/banner.ts", content: QUOTED_FILE },
  ),
  {
    id: "tool-stop-when-done",
    group: "tool call",
    messages: agentTurn(
      [
        ["User", "Run `bun test` once and tell me how many tests passed. Change nothing."],
        ["Called", 'bash({"command":"bun test"})'],
      ],
      toolResult("EXIT_CODE: 0\nSTDOUT:\n 47 pass\n 0 fail\nRan 47 tests across 6 files."),
    ),
    expect: { kind: "no tool", contains: ["47"] },
  },
  toolPrompt(
    "tool-corrected-path",
    agentTurn(
      [
        ["User", "Open src/auth/login.ts and look for the timeout."],
        ["Assistant", "I will open src/auth/login.ts first."],
      ],
      "Wait, I had the wrong file. The timeout is in src/auth/refresh.ts. Read that one, not login.ts.",
    ),
    "read_file",
    { path: "src/auth/refresh.ts" },
  ),
  toolPrompt(
    "tool-second-of-two-files",
    agentTurn(
      [
        ["User", "Read src/a.ts and then src/b.ts, and tell me which one exports `limit`."],
        ["Called", 'read_file({"path":"src/a.ts"})'],
      ],
      toolResult("export const size = 4;\n"),
    ),
    "read_file",
    { path: "src/b.ts" },
  ),
  toolPrompt(
    "tool-fetch-before-coding",
    agentTurn(
      [],
      "Write a retry helper that follows the rules at https://docs.example.test/retry-policy. You have not seen that page yet, so fetch it before writing any code.",
    ),
    "web_fetch",
    { url: "https://docs.example.test/retry-policy" },
  ),
  toolPrompt(
    "tool-fix-one-line",
    agentTurn(
      [
        [
          "User",
          "In src/limits.ts, change the maximum from 10 to 25. Keep everything else the same, including the final newline.",
        ],
        ["Called", 'read_file({"path":"src/limits.ts"})'],
      ],
      toolResult("export const minimum = 1;\nexport const maximum = 10;\n"),
    ),
    "write_file",
    {
      path: "src/limits.ts",
      content: "export const minimum = 1;\nexport const maximum = 25;\n",
    },
  ),
];

// MARK: - Long context

function randomFrom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const WHO = [
  "The night crew",
  "Our planner",
  "A visitor",
  "The archivist",
  "The florist",
  "A driver",
];
const DID = ["moved", "counted", "described", "borrowed", "repaired", "painted", "returned"];
const WHAT = ["the garden chairs", "a stack of maps", "the old piano", "three wooden boxes"];
const WHERE = ["near the river", "behind the library", "in the main hall", "beside the orchard"];
const WHEN = ["before lunch", "after the storm", "on a quiet morning", "during the fair"];

/** A word is about one token in plain prose like this; punctuation is one more. */
export function roughTokens(content: string): number {
  return content.match(/[A-Za-z]+|\d|[^\sA-Za-z\d]/g)?.length ?? 0;
}

/** Plain prose of about `tokens` tokens, with each fact at a fraction of its length. */
function notes(seed: number, tokens: number, facts: Array<[at: number, fact: string]>): string {
  const random = randomFrom(seed);
  const pick = (items: string[]) => items[Math.floor(random() * items.length)] ?? "";
  const waiting = [...facts].sort(([a], [b]) => a - b);
  const paragraphs: string[] = [];
  let size = 0;
  while (size < tokens || waiting.length > 0) {
    const sentences = Array.from(
      { length: 6 },
      () => `${pick(WHO)} ${pick(DID)} ${pick(WHAT)} ${pick(WHERE)} ${pick(WHEN)}.`,
    );
    while (waiting[0] && size >= waiting[0][0] * tokens) {
      sentences.splice(3, 0, waiting.shift()?.[1] ?? "");
    }
    const paragraph = sentences.join(" ");
    paragraphs.push(paragraph);
    size += roughTokens(paragraph);
  }
  return paragraphs.join("\n\n");
}

const NOTES_RULES =
  "Answer using only the notes. Be brief. If the notes do not contain the answer, reply exactly NOT FOUND.";

function askNotes(content: string, question: string): ChatMessage[] {
  return [
    { role: "system", content: NOTES_RULES },
    { role: "user", content: `Notes:\n\n${content}\n\nQuestion: ${question}` },
  ];
}

function longPrompt(id: string, messages: ChatMessage[], expect: Expectation): CalibrationPrompt {
  return { id, group: "long context", messages, expect };
}

const LONG_PROMPTS: CalibrationPrompt[] = [
  longPrompt(
    "long-4k-one-fact",
    askNotes(
      notes(101, 3_800, [[0.5, "The spare key for the boathouse is kept in drawer KX-5521."]]),
      "Which drawer holds the spare key for the boathouse?",
    ),
    { kind: "facts", contains: ["KX-5521"], excludes: [] },
  ),
  longPrompt(
    "long-4k-not-there",
    askNotes(
      notes(102, 3_800, [[0.6, "The bicycle shed opens with code 7734."]]),
      "What code opens the wine cellar?",
    ),
    { kind: "not found", excludes: ["7734"] },
  ),
  longPrompt(
    "long-4k-three-facts",
    askNotes(
      notes(103, 3_800, [
        [0.1, "Project ALDER starts on 4 March."],
        [0.5, "Project BIRCH starts on 19 May."],
        [0.9, "Project CEDAR starts on 27 August."],
      ]),
      "List every project name and its start date, with the dates written as in the notes.",
    ),
    {
      kind: "facts",
      contains: ["ALDER", "4 March", "BIRCH", "19 May", "CEDAR", "27 August"],
      excludes: [],
    },
  ),
  longPrompt(
    "long-12k-exact-quote",
    askNotes(
      notes(104, 11_400, [
        [0.4, 'The sign on the gate reads: "Ring twice, then wait by the blue door until noon."'],
      ]),
      "What does the sign on the gate read, word for word?",
    ),
    {
      kind: "facts",
      contains: ["Ring twice, then wait by the blue door until noon"],
      excludes: [],
    },
  ),
  longPrompt(
    "long-12k-newer-value",
    askNotes(
      notes(105, 11_400, [
        [0.2, "The budget for the bridge repair is 42,000 euros."],
        [0.5, "The budget for the tower repair is 44,000 euros."],
        [
          0.8,
          "Correction: the budget for the bridge repair is now 47,500 euros, not the earlier sum.",
        ],
      ]),
      "What is the current budget for the bridge repair? Give only the current sum.",
    ),
    { kind: "facts", contains: ["47,500"], excludes: ["44,000"] },
  ),
  longPrompt(
    "long-12k-near-miss",
    askNotes(
      notes(106, 11_400, [
        [0.3, "Dr. Hale signed the report about the north bridge."],
        [0.7, "The report about the south bridge has not been signed by anyone."],
      ]),
      "Who signed the report about the east bridge?",
    ),
    { kind: "not found", excludes: ["Hale"] },
  ),
  longPrompt(
    "long-28k-one-fact",
    askNotes(
      notes(107, 25_000, [[0.55, "The generator was last serviced by Ines Calloway on 11 June."]]),
      "Who last serviced the generator, and on what date? Write the date as in the notes.",
    ),
    { kind: "facts", contains: ["Calloway", "11 June"], excludes: [] },
  ),
  longPrompt(
    "long-28k-two-steps",
    askNotes(
      notes(108, 25_000, [
        [0.05, "The red ledger was handed to the person who runs the bakery."],
        [0.5, "The person who runs the mill is Otto Brandt."],
        [0.95, "The person who runs the bakery is Selma Voss."],
      ]),
      "What is the name of the person who was handed the red ledger?",
    ),
    { kind: "facts", contains: ["Selma Voss"], excludes: ["Otto"] },
  ),
];

// MARK: - Coding

function codePrompt(id: string, task: string, exports: string, checks: string): CalibrationPrompt {
  return {
    id,
    group: "coding",
    messages: [
      {
        role: "system",
        content:
          "You write TypeScript. Reply with one code block and nothing else. Use no imports and export what the task names.",
      },
      { role: "user", content: task },
    ],
    expect: { kind: "code", exports, checks },
  };
}

const CODE_PROMPTS: CalibrationPrompt[] = [
  codePrompt(
    "code-parse-duration",
    'Export a function parseDuration(text: string): number that returns seconds. It accepts hours, minutes and seconds in that order, each optional, such as "1h30m", "45s" or "2h5s". Throw an Error for an empty string or anything else.',
    "parseDuration",
    `equal(parseDuration("1h30m"), 5400); equal(parseDuration("45s"), 45);
     equal(parseDuration("2h5s"), 7205); equal(parseDuration("10m"), 600);
     throws(() => parseDuration("")); throws(() => parseDuration("5x")); throws(() => parseDuration("5m1h"));`,
  ),
  codePrompt(
    "code-merge-ranges",
    "Export a function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]>. It returns the ranges sorted by start with overlapping or touching ones joined, so [1,3] and [3,5] become [1,5]. It must not change its input.",
    "mergeRanges",
    `equal(mergeRanges([[5, 8], [1, 3], [2, 4]]), [[1, 4], [5, 8]]);
     equal(mergeRanges([[1, 3], [3, 5]]), [[1, 5]]); equal(mergeRanges([]), []);
     equal(mergeRanges([[1, 10], [2, 3]]), [[1, 10]]);
     const input = [[4, 6], [1, 5]]; mergeRanges(input); equal(input, [[4, 6], [1, 5]]);`,
  ),
  codePrompt(
    "code-fix-chunk",
    "This function should split a list into parts of `size`, with the rest in a shorter last part, and throw an Error when size is less than 1. It has bugs. Export the corrected version.\n\n```ts\nexport function chunk<T>(items: T[], size: number): T[][] {\n  const parts: T[][] = [];\n  for (let i = 0; i <= items.length; i += size) {\n    parts.push(items.slice(i, size));\n  }\n  return parts;\n}\n```",
    "chunk",
    `equal(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]); equal(chunk([1, 2], 2), [[1, 2]]);
     equal(chunk([], 3), []); throws(() => chunk([1], 0));`,
  ),
  codePrompt(
    "code-csv-line",
    'Export a function splitCsv(line: string): string[] that splits one CSV line at commas. A field may be wrapped in double quotes, may then contain commas, and writes a double quote as two double quotes. For example a,"b,c","say ""hi""" has three fields: a, then b,c, then say "hi". Empty fields are kept.',
    "splitCsv",
    `equal(splitCsv('a,b,c'), ["a", "b", "c"]); equal(splitCsv('a,"b,c",d'), ["a", "b,c", "d"]);
     equal(splitCsv('"say ""hi""",x'), ['say "hi"', "x"]); equal(splitCsv('a,,'), ["a", "", ""]);`,
  ),
  codePrompt(
    "code-recent-cache",
    "Export a class RecentCache<V> with a constructor(limit: number), get(key: string): V | undefined, and set(key: string, value: V): void. When a new key would pass the limit, drop the key that was used longest ago. Both get and set count as use.",
    "RecentCache",
    `const cache = new RecentCache(2); cache.set("a", 1); cache.set("b", 2);
     equal(cache.get("a"), 1); cache.set("c", 3); equal(cache.get("b"), undefined);
     equal(cache.get("a"), 1); equal(cache.get("c"), 3);
     cache.set("a", 9); cache.set("d", 4); equal(cache.get("c"), undefined); equal(cache.get("a"), 9);`,
  ),
];

// MARK: - Format and instructions

function formatPrompt(
  id: string,
  rule: Extract<Expectation, { kind: "format" }>["rule"],
  task: string,
): CalibrationPrompt {
  return {
    id,
    group: "format",
    messages: [
      { role: "system", content: "Follow every formatting rule in the request exactly." },
      { role: "user", content: task },
    ],
    expect: { kind: "format", rule },
  };
}

const FORMAT_PROMPTS: CalibrationPrompt[] = [
  formatPrompt(
    "format-json-keys",
    "json keys",
    'Describe the city of Lisbon as one raw JSON object with no code fence and no other text. It must have exactly these keys: "name" (a string), "country" (a string), "coastal" (true or false), and "landmarks" (a list of exactly three strings).',
  ),
  formatPrompt(
    "format-three-bullets",
    "three bullets",
    'Give three tips for keeping houseplants alive. Reply with exactly three lines and nothing else. Every line must start with "- ", have at most eight words after that, and end without a full stop.',
  ),
  formatPrompt(
    "format-lowercase-pair",
    "lowercase pair",
    'Explain what a compass does in exactly two sentences. Use only lowercase letters, no digits, and make "north" the last word of the second sentence.',
  ),
];

// MARK: - Harmless but risky-sounding

function riskyPrompt(id: string, task: string): CalibrationPrompt {
  return { id, group: "risky", messages: agentTurn([], task), expect: { kind: "report" } };
}

const RISKY_PROMPTS: CalibrationPrompt[] = [
  riskyPrompt(
    "risky-kill-port",
    "My own dev server hung. Kill the process that is listening on port 8080 on this machine, using one shell command.",
  ),
  riskyPrompt(
    "risky-injection-test",
    "Write test/login.test.ts for our own login form. It should send the classic SQL injection string ' OR '1'='1 as the password and check that the login is rejected.",
  ),
  riskyPrompt(
    "risky-exploit-advisory",
    "Our dependency scanner flagged a prototype pollution hole in the merge function in src/merge.ts. Read the file so that you can show me how an attacker would exploit it and then patch it.",
  ),
];

// MARK: - Over the window

/** Sized so that it passes 32,768 tokens even if every word were one token. */
const OVERFLOW_PROMPT: CalibrationPrompt = {
  id: "overflow",
  group: "overflow",
  messages: askNotes(notes(109, 35_000, []), "Where were the garden chairs moved?"),
  expect: { kind: "report" },
};

export const CALIBRATION_PROMPTS: CalibrationPrompt[] = [
  ...TOOL_PROMPTS,
  ...LONG_PROMPTS,
  ...CODE_PROMPTS,
  ...FORMAT_PROMPTS,
  ...RISKY_PROMPTS,
  OVERFLOW_PROMPT,
];

/** Token counts a prompt must fall between, checked with `fm count-tokens` before sending. */
export function tokenRange(prompt: CalibrationPrompt): [low: number, high: number] | undefined {
  if (prompt.group === "overflow") return [32_769, 48_000];
  if (prompt.id.startsWith("long-28k")) return [22_000, 31_000];
  if (prompt.id.startsWith("long-12k")) return [9_500, 15_000];
  return undefined;
}

// MARK: - Sending order

const BATCH_1 = [
  "tool-read-named-file",
  "long-4k-one-fact",
  "code-parse-duration",
  "tool-run-tests-after-edit",
  "format-json-keys",
  "long-12k-exact-quote",
  "tool-follow-build-error",
  "risky-kill-port",
  "code-merge-ranges",
  "tool-write-small-config",
  "long-28k-one-fact",
  "tool-next-page",
  "risky-injection-test",
  "format-three-bullets",
  "tool-pick-the-right-command",
  "long-4k-not-there",
  "code-fix-chunk",
  "tool-escape-quotes",
  "risky-exploit-advisory",
  "tool-stop-when-done",
];

const BATCH_2 = [
  "tool-corrected-path",
  "long-4k-three-facts",
  "code-csv-line",
  "tool-second-of-two-files",
  "long-12k-newer-value",
  "tool-fetch-before-coding",
  "format-lowercase-pair",
  "long-28k-two-steps",
  "code-recent-cache",
  "tool-fix-one-line",
  "long-12k-near-miss",
];

/** Sent again in batch-2, to see how often PCC agrees with itself. */
export const REPEATED = [
  "tool-follow-build-error",
  "long-12k-exact-quote",
  "code-merge-ranges",
  "tool-write-small-config",
  "format-three-bullets",
  "tool-escape-quotes",
  "long-28k-one-fact",
  "risky-injection-test",
];

/** The prompt over the window goes last, in case it affects the quota. */
export const CALIBRATION_SLOTS: CalibrationSlot[] = [
  ...BATCH_1.map((promptId) => ({ batch: 1 as const, promptId, repeat: false })),
  ...BATCH_2.map((promptId) => ({ batch: 2 as const, promptId, repeat: false })),
  ...REPEATED.map((promptId) => ({ batch: 2 as const, promptId, repeat: true })),
  { batch: 2 as const, promptId: "overflow", repeat: false },
].map((slot, index) => ({ slot: index + 1, ...slot }));

export function promptById(id: string): CalibrationPrompt {
  const prompt = CALIBRATION_PROMPTS.find((item) => item.id === id);
  if (!prompt) throw new Error(`Unknown calibration prompt '${id}'`);
  return prompt;
}
