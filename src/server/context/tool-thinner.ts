import type { OpenAITool } from "../openai/index.js";

const SCHEMA_BUDGET_CHARS = 12_000;

export class ToolSchemaThinner {
  thin(tools: OpenAITool[], activeNames: ReadonlySet<string> = new Set()): OpenAITool[] {
    const normalized = tools.map((tool) => ({
      ...tool,
      function: {
        ...tool.function,
        description: tool.function.description?.slice(0, 120),
        parameters: thinSchema(tool.function.parameters),
      },
    }));
    if (JSON.stringify(normalized).length <= SCHEMA_BUDGET_CHARS) return normalized;
    const pinned = normalized.filter((tool) => activeNames.has(tool.function.name));
    const others = normalized.filter((tool) => !activeNames.has(tool.function.name));
    const selected = [...pinned];
    for (const tool of others) {
      if (JSON.stringify([...selected, tool]).length > SCHEMA_BUDGET_CHARS) continue;
      selected.push(tool);
    }
    return selected;
  }
}

function thinSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(thinSchema);
  if (!value || typeof value !== "object") return value;
  const omitted = new Set(["examples", "default", "title", "$schema", "additionalProperties"]);
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !omitted.has(key))
      .map(([key, child]) => [key, thinSchema(child)]),
  );
}
