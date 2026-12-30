import type { OpenAITool } from "../openai/index.js";
import { DEFAULT_CONTEXT_SESSION_ID } from "./session-id.js";
import type { ContextStore } from "./store.js";

export const INTERNAL_TOOLS = ["ccr_inspect", "memory_search"] as const;

export type InternalToolName = (typeof INTERNAL_TOOLS)[number];

export function isInternalToolName(name: string): name is InternalToolName {
  return (INTERNAL_TOOLS as readonly string[]).includes(name);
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
          description: "Retrieve an evicted context artifact by id and optional line range.",
          parameters: {
            type: "object",
            properties: {
              id: { type: "string" },
              start: { type: "integer" },
              end: { type: "integer" },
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
          description: "Search earlier context artifacts for relevant details.",
          parameters: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
        },
      },
    ];
  }

  execute(name: string, args: string): string {
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(args) as Record<string, unknown>;
    } catch {
      return "Invalid JSON arguments";
    }
    if (name === "memory_search") {
      const query = typeof value.query === "string" ? value.query : "";
      return JSON.stringify(
        this.store
          .search(query, 5, this.sessionId)
          .map(({ id, body, score }) => ({ id, body: body.slice(0, 1800), score })),
      );
    }
    if (name !== "ccr_inspect" || typeof value.id !== "string")
      return "Unknown internal tool or missing id";
    const body = this.store.get(value.id, this.sessionId);
    if (!body) return `Artifact '${value.id}' is not available`;
    const lines = body.split("\n");
    const start = Number.isInteger(value.start) ? Math.max(1, Number(value.start)) : 1;
    const end = Number.isInteger(value.end)
      ? Math.min(lines.length, Number(value.end))
      : Math.min(lines.length, start + 100);
    const selected = lines.slice(start - 1, Math.max(start, end)).map((line, index) => ({
      number: start + index,
      line,
    }));
    const query = typeof value.query === "string" ? value.query : "";
    const filtered = query
      ? selected.filter((entry) => entry.line.toLowerCase().includes(query.toLowerCase()))
      : selected;
    const rendered = filtered.map((entry) => `${entry.number}: ${entry.line}`).join("\n");
    if (rendered.length <= 12_000) return rendered;
    const kept = rendered.slice(0, 12_000);
    const lastNumber = Number(kept.match(/(?:^|\n)(\d+): [^\n]*$/)?.[1] ?? start);
    return `${kept}\n[Result truncated at 12000 characters. Fetch the rest with ccr_inspect id=${value.id} start=${lastNumber + 1}.]`;
  }
}
