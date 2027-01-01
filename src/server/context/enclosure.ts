import type { OpenAITool } from "../openai/index.js";
import { type InspectRequest, MAX_INSPECT_CHARS, inspectArtifact } from "./inspect.js";
import { excerptForQuery } from "./preprocessors.js";
import { DEFAULT_CONTEXT_SESSION_ID } from "./session-id.js";
import type { ContextStore } from "./store.js";

export const INTERNAL_TOOLS = ["ccr_inspect", "memory_search"] as const;

export type InternalToolName = (typeof INTERNAL_TOOLS)[number];

export function isInternalToolName(name: string): name is InternalToolName {
  return (INTERNAL_TOOLS as readonly string[]).includes(name);
}

const MAX_HIT_CHARS = 1800;

export interface RetrievalOptions {
  /** Upper bound on the rendered text, before the notice. */
  maxChars?: number;
  /** Hidden retrieval calls the model may still make after this one. */
  callsLeft?: number;
}

export interface Retrieval {
  text: string;
  /** Says that text was left out and how to fetch it. */
  notice?: string;
  /** Names the source and range without its content. */
  source: string;
  /** Artifacts this call looked at. */
  ids: string[];
}

export class BoundaryEnclosure {
  constructor(
    private readonly store: ContextStore,
    private readonly sessionId = DEFAULT_CONTEXT_SESSION_ID,
  ) {}

  definitions(): OpenAITool[] {
    return [
      {
        type: "function",
        function: {
          name: "ccr_inspect",
          description:
            "Retrieve an evicted context artifact by id and optional line range. Set query to an exact text to get only its matches from the whole artifact.",
          parameters: {
            type: "object",
            properties: {
              id: { type: "string" },
              start: { type: "integer" },
              end: { type: "integer" },
              offset: { type: "integer" },
              query: { type: "string" },
            },
            required: ["id"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "memory_search",
          description:
            "Search earlier context artifacts for relevant details, using distinctive terms from the question.",
          parameters: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
        },
      },
    ];
  }

  execute(name: string, args: string, options?: RetrievalOptions): string {
    const { text, notice } = this.retrieve(name, args, options);
    return notice ? `${text}\n${notice}` : text;
  }

  retrieve(name: string, args: string, options: RetrievalOptions = {}): Retrieval {
    const failed = (text: string): Retrieval => ({ text, source: "no artifact", ids: [] });
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(args) as Record<string, unknown>;
    } catch {
      return failed("Invalid JSON arguments");
    }
    if (name === "memory_search") {
      const query = typeof value.query === "string" ? value.query : "";
      return this.search(query, options.maxChars);
    }
    if (name !== "ccr_inspect" || typeof value.id !== "string")
      return failed("Unknown internal tool or missing id");
    const id = value.id;
    const body = this.store.get(id, this.sessionId);
    if (!body) return failed(`Artifact '${id}' is not available`);
    const integer = (key: string) =>
      Number.isInteger(value[key]) ? Number(value[key]) : undefined;
    const page = inspectArtifact(
      body,
      {
        id,
        start: integer("start"),
        end: integer("end"),
        offset: integer("offset"),
        query: typeof value.query === "string" && value.query ? value.query : undefined,
      },
      Math.min(options.maxChars ?? MAX_INSPECT_CHARS, MAX_INSPECT_CHARS),
    );
    return {
      text: page.text,
      notice: page.next && continuationNotice(page.covered, page.next, options.callsLeft),
      source: `artifact ${id} ${page.covered}`,
      ids: [id],
    };
  }

  private search(query: string, maxChars = Number.POSITIVE_INFINITY): Retrieval {
    // Rank by passage, then collect bounded matches across the whole artifact.
    const hits = this.store.search(query, 5, this.sessionId).map((hit) => ({
      ...hit,
      body: this.store.get(hit.id, this.sessionId) ?? hit.body,
    }));
    const limit = Math.min(MAX_HIT_CHARS, Math.floor(maxChars / Math.max(1, hits.length)));
    return {
      text: JSON.stringify(
        hits.map(({ id, body, score }) => ({
          id,
          body: body.length > limit ? excerptForQuery(body, query, limit) : body,
          score,
          ...(body.length > limit ? { truncated: true } : {}),
        })),
      ),
      source: `search ${JSON.stringify(query)}`,
      ids: hits.map((hit) => hit.id),
    };
  }
}

function continuationNotice(
  covered: string,
  next: InspectRequest,
  callsLeft: number | undefined,
): string {
  if (callsLeft === 0) {
    return `[Result truncated: showing ${covered}. No retrieval calls are left. If the answer may be in the missing part, say so.]`;
  }
  const left =
    callsLeft === undefined
      ? ""
      : ` ${callsLeft} retrieval ${callsLeft === 1 ? "call" : "calls"} left.`;
  const hint = next.query
    ? " More matches follow."
    : ' If the rest is too long to page through, add "query" with an exact text to find.';
  return `[Result truncated: showing ${covered}. Fetch the rest with ccr_inspect ${JSON.stringify(next)}.${left}${hint}]`;
}
