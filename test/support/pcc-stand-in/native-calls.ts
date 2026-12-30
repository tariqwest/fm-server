// ============================================================================
// native-calls.ts — Tool calls that a host took out of the reply text.
//
// fm-server asks for tool calls as JSON text. Gemma often writes its own format
// instead, `<|tool_call>call:name({...})<tool_call|>`, and the host removes that
// from the text, leaving nothing. With `logprobs: true` the host still lists every
// token, so the call can be read from there and put in the form that was asked for.
// ============================================================================

export interface WireToken {
  token: string;
  bytes?: number[] | null;
}

export interface WireToolCall {
  function?: { name?: string; arguments?: unknown };
}

/** The reply as the model wrote it, or undefined when the host lists no tokens. */
export function rawText(tokens: WireToken[] | null | undefined): string | undefined {
  if (!tokens?.length) return undefined;
  // One character can be split over several tokens, so join bytes where there are any.
  return Buffer.concat(
    tokens.map(({ token, bytes }) => (bytes ? Buffer.from(bytes) : Buffer.from(token))),
  ).toString("utf8");
}

/** Text inside Gemma's thought markers; an empty pair means it did not think. */
export function thoughtText(raw: string): string {
  return /<\|channel>thought([\s\S]*?)(?:<channel\|>|$)/.exec(raw)?.[1]?.trim() ?? "";
}

/**
 * The calls as fm-server's JSON, or undefined when there are none or one of them
 * is broken. A broken call is not repaired: that would hide the model's mistake.
 */
export function callsAsText(
  native: WireToolCall[] | null | undefined,
  raw: string | undefined,
): string | undefined {
  // Sometimes the markers are around the very JSON fm-server asks for.
  const asked = /<\|tool_call>(?:call:)?\s*(\{\s*"tool_calls"[\s\S]*?)<tool_call\|>/.exec(
    raw ?? "",
  );
  if (asked?.[1]) return asked[1].trim();
  const calls = native?.length
    ? native.map(({ function: call }) => readCall(call?.name, call?.arguments))
    : [...(raw ?? "").matchAll(/<\|tool_call>call:([\w.-]+)([\s\S]*?)<tool_call\|>/g)].map(
        ([, name, args = ""]) => readCall(name, readArguments(args)),
      );
  if (calls.length === 0 || calls.includes(undefined)) return undefined;
  return JSON.stringify({
    tool_calls: calls.map((call, index) => ({
      id: `call_${index + 1}`,
      type: "function",
      function: call,
    })),
  });
}

function readCall(name: string | undefined, args: unknown) {
  if (!name || args === undefined) return undefined;
  return { name, arguments: typeof args === "string" ? args : JSON.stringify(args) };
}

/** `({"path": "a"})` as seen from the host, or Gemma's documented `{path:<|"|>a<|"|>}`. */
function readArguments(text: string): unknown {
  const json = /^\(([\s\S]*)\)$/.exec(text.trim())?.[1] ?? text;
  try {
    return JSON.parse(json);
  } catch {}
  let rest = /^\{([\s\S]*)\}$/.exec(text.trim())?.[1];
  if (rest === undefined) return undefined;
  const args: Record<string, unknown> = {};
  while (rest) {
    const field =
      /^\s*(\w+):(?:<\|"\|>([\s\S]*?)<\|"\|>|(true|false|null|-?[\d.]+))\s*(?:,|$)/.exec(rest);
    if (!field?.[1]) return undefined;
    args[field[1]] = field[2] ?? JSON.parse(field[3] ?? "null");
    rest = rest.slice(field[0].length);
  }
  return args;
}
