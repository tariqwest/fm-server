// ============================================================================
// native-calls.ts — Tool calls that a host took out of the reply text.
//
// fm-server asks for tool calls as JSON text. Gemma often writes its own format
// instead, `<|tool_call>call:name({...})<tool_call|>`, and the host removes that
// from the text, leaving nothing. With `logprobs: true` the host still lists every
// token, so the call can be read from there and put in the form that was asked for.
// The full sweep on 2026-12-30 recorded three more shapes: a `tool(s):` prefix on
// the native form, a `tool_calls:` label on the asked-for JSON, and one bare array
// after a stray quote. All are read here; anything that does not parse whole stays
// un-restored and flagged.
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
  const text = raw ?? "";
  // Sometimes the markers are around the very JSON fm-server asks for. Gemma also
  // labels that JSON `call:tool_calls:{…}`, and once wrote the bare array under a
  // stray quote, `call:tool_calls":[…]`. The label is not part of the JSON. The
  // sweep also caught one envelope missing the function object's closing brace
  // (`…"arguments": "…"}]}`); that single brace is added only when the result
  // parses whole and every call reads — anything else stays flagged.
  const asked =
    /<\|tool_call>(?:call:(?:tool_calls:)?)?\s*(\{\s*"tool_calls"[\s\S]*?)<tool_call\|>/.exec(text);
  if (asked?.[1]) {
    const envelope = asked[1].trim();
    if (envelopeCalls(envelope)) return envelope;
    const closed = envelope.replace(/"\}\]\}$/, '"}}]}');
    if (closed !== envelope && envelopeCalls(closed)) return closed;
  }
  const labelled = /<\|tool_call>call:tool_calls"?:(\[[\s\S]*?)<tool_call\|>/.exec(text);
  if (labelled?.[1]) {
    const array = arrayCalls(labelled[1]);
    if (array) return array;
  }
  const calls = native?.length
    ? native.map(({ function: call }) => readCall(call?.name, call?.arguments))
    : [...text.matchAll(/<\|tool_call>call:(?:tool\(s\):)?([\w.-]+)([\s\S]*?)<tool_call\|>/g)].map(
        ([, name, args = ""]) => readCall(name, readArguments(args)),
      );
  if (calls.length === 0 || calls.includes(undefined)) return undefined;
  return envelopeOf(calls);
}

/** The envelope verbatim, only when it parses and every call reads whole. */
function envelopeCalls(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  const list = (parsed as { tool_calls?: unknown }).tool_calls;
  if (!Array.isArray(list) || list.length === 0) return false;
  return list.every((item) => {
    const call = (item as WireToolCall | null)?.function;
    return readCall(call?.name, call?.arguments) !== undefined;
  });
}

/** The bare `[{"id":…,"function":{…}}]` form, kept only when every call reads whole. */
function arrayCalls(text: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
  const calls = parsed.map((item) => {
    const call = (item as WireToolCall | null)?.function;
    return readCall(call?.name, call?.arguments);
  });
  if (calls.includes(undefined)) return undefined;
  return envelopeOf(calls);
}

function envelopeOf(calls: Array<{ name: string; arguments: string } | undefined>): string {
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
