import type { OpenAIMessage } from "../openai/index.js";

const MAX_OUTPUT_CHARS = 24_000;

export class PayloadPreprocessor {
  process(messages: OpenAIMessage[]): OpenAIMessage[] {
    return messages.map((message) => {
      if (message.role !== "tool" || typeof message.content !== "string") return message;
      const content = reducePayload(message.content);
      return content === message.content ? message : { ...message, content };
    });
  }
}

export function reducePayload(input: string): string {
  const escapeCharacter = String.fromCharCode(27);
  const text = input.replace(new RegExp(`${escapeCharacter}\\[[0-?]*[ -/]*[@-~]`, "g"), "");
  if (text.length <= MAX_OUTPUT_CHARS) return reduceStructuredText(text);
  const reduced = reduceStructuredText(text);
  if (reduced.length <= MAX_OUTPUT_CHARS) return reduced;
  return `${reduced.slice(0, 11_500)}\n… [${reduced.length - 23_000} characters elided; original content retained by caller] …\n${reduced.slice(-11_500)}`;
}

function reduceStructuredText(text: string): string {
  if (/^\s*[\[{]/.test(text)) {
    try {
      const value: unknown = JSON.parse(text);
      const compact = JSON.stringify(reduceJson(value));
      if (compact.length < text.length) return compact;
    } catch {
      // Continue with deterministic line-oriented reducers for partial JSON/log output.
    }
  }
  if (/^diff --git /m.test(text)) {
    return text
      .split(/(?=^diff --git )/m)
      .slice(0, 25)
      .map((file) => {
        const lines = file.split("\n");
        const kept = lines.filter(
          (line, index) => index < 8 || line.startsWith("+") || line.startsWith("-"),
        );
        return kept.slice(0, 53).join("\n");
      })
      .join("\n");
  }
  if (/^(?:[^\n:]+:\d+(?::\d+)?:|\s*at .+\(.+\))/m.test(text)) {
    const groups = new Map<string, string[]>();
    for (const line of text.split("\n")) {
      const match = line.match(/^(.+?:\d+(?::\d+)?):/);
      const key = match?.[1]?.replace(/:\d+(?::\d+)?$/, "") ?? "diagnostics";
      const group = groups.get(key) ?? [];
      if (group.length < 6) group.push(line);
      groups.set(key, group);
    }
    return [...groups.entries()]
      .slice(0, 25)
      .map(([file, lines]) => `${file}:\n${lines.join("\n")}`)
      .join("\n");
  }
  const lines = text.split("\n");
  if (lines.length > 80) {
    const errors = lines.filter((line) => /error|failed|warning|exception|fatal/i.test(line));
    return [...lines.slice(0, 20), "…", ...errors.slice(-40), "…", ...lines.slice(-20)].join("\n");
  }
  return text;
}

function reduceJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (value.length <= 8) return value.map(reduceJson);
    const middle = value
      .slice(2, -1)
      .filter((item) => /error|warn|null|fail/i.test(JSON.stringify(item)))
      .slice(0, 5);
    return [
      reduceJson(value[0]),
      reduceJson(value[1]),
      ...middle.map(reduceJson),
      reduceJson(value.at(-1)),
    ];
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length > 60)
      return Object.fromEntries(
        [...entries.slice(0, 40), ...entries.slice(-10)].map(([k, v]) => [k, reduceJson(v)]),
      );
    return Object.fromEntries(entries.map(([k, v]) => [k, reduceJson(v)]));
  }
  return value;
}
