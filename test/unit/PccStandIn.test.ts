// ============================================================================
// PccStandIn.test.ts — The PCC stand-in, against a fake provider and fake PCC.
//
// Requests travel through the real fm-serve-anywhere client in a child process,
// because the client reads its socket from the environment.
// ============================================================================

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AfmError } from "../../src/server/errors/AfmError.js";
import { ToolCallHandler } from "../../src/server/tools/ToolCallHandler.js";
import { startFakeFmServe } from "../support/fake-fm-serve.js";
import { initConfig, parseConfig } from "../support/pcc-stand-in/config.js";
import { FAKE_REPLY, startFakeProvider } from "../support/pcc-stand-in/fake-provider.js";
import { GEMMA_EMPTY_REPLIES } from "../support/pcc-stand-in/gemma-empty-replies.js";
import { PCC_WINDOW, SpendGuard, pccDelayMs } from "../support/pcc-stand-in/limits.js";
import { callsAsText } from "../support/pcc-stand-in/native-calls.js";
import { createProvider } from "../support/pcc-stand-in/provider.js";
import {
  APPROVED_PCC_PROMPTS,
  PccLedger,
  RecordingStore,
  worthRecording,
} from "../support/pcc-stand-in/recordings.js";
import { childEnv, parseCommandLine, summarize } from "../support/pcc-stand-in/run.js";
import { FM_ERRORS, type StandInOptions, startPccStandIn } from "../support/pcc-stand-in/server.js";
import { type RunScores, modeSpread, readRow, rowSpread } from "../support/pcc-stand-in/spread.js";
import { checkHosts, readUpstream } from "../support/pcc-stand-in/upstream.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const KEY = "test-key-that-must-not-leak";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pcc-test-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function standIn(options: Omit<StandInOptions, "label">) {
  const server = startPccStandIn({ label: "STAND-IN test", ...options });
  cleanups.push(() => server.stop());
  return server;
}

function config(baseUrl = "https://provider.example/v1") {
  const model = { id: "some/model", inputPerMTok: 1, outputPerMTok: 2, extraBody: {} };
  return parseConfig({ baseUrl, apiKeyEnv: "PCC_STAND_IN_API_KEY", models: { main: model } });
}

function live(options: Partial<StandInOptions> = {}, guard = new SpendGuard(20, 5)) {
  const fake = startFakeProvider();
  cleanups.push(() => fake.stop());
  const settings = config(fake.baseUrl);
  const provider = createProvider({
    config: settings,
    model: settings.models.main,
    apiKey: KEY,
    retryDelayMs: 1,
  });
  return {
    fake,
    guard,
    server: standIn({ backend: { mode: "live", provider, guard }, ...options }),
  };
}

const ask = (content: string) => ({ model: "pcc", messages: [{ role: "user", content }] });

async function post(socket: string, body: unknown) {
  const response = await fetch("http://localhost/v1/chat/completions", {
    unix: socket,
    method: "POST",
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

async function pccHealth(socket: string) {
  const response = await fetch("http://localhost/health", { unix: socket });
  const body = (await response.json()) as {
    status: string;
    models: Array<{ name: string; available: boolean; quota?: { limit_reached: boolean } }>;
  };
  return { status: body.status, pcc: body.models.find((model) => model.name === "pcc") };
}

/** Sends one prompt with fm-serve-anywhere, the client fm-server uses. */
async function throughClient(env: Record<string, string>, stream: boolean): Promise<string> {
  const script = `
    import { respond } from "fm-serve-anywhere";
    try {
      const out = await respond("hello", { model: "pcc", stream: ${stream} });
      if (${stream}) { let all = ""; for await (const part of out) all += part.text; console.log(all); }
      else console.log(out.text);
    } catch (err) { console.log("ERROR " + err.message); }`;
  const child = Bun.spawn(["bun", "-e", script], {
    cwd: ROOT,
    env: { ...process.env, ...env } as Record<string, string>,
    stdout: "pipe",
  });
  return (await new Response(child.stdout).text()).trim();
}

describe("live stand-in", () => {
  test("answers fm-server's client, streamed and whole", async () => {
    const { fake, server } = live();
    expect(await throughClient(server.env, true)).toBe(FAKE_REPLY);
    expect(await throughClient(server.env, false)).toBe(FAKE_REPLY);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(fake.calls[0]?.body).toMatchObject({ model: "some/model", stream: false });
  });

  test("labels itself in health", async () => {
    const { server } = live();
    expect(await pccHealth(server.socket)).toMatchObject({
      status: "STAND-IN test",
      pcc: { available: true },
    });
  });

  test("turns away a prompt over PCC's window without sending it", async () => {
    const { fake, server } = live({ countTokens: async () => PCC_WINDOW });
    const reply = await post(server.socket, ask("x".repeat(PCC_WINDOW)));
    expect(reply.status).toBe(500);
    expect(reply.text).toContain("exceeded the model's context size");
    expect(fake.calls).toHaveLength(0);
    expect(server.requests[0]?.outcome).toBe("overflow");
  });

  test("simulates spent quota in both forms seen on PCC", async () => {
    const plain = live({ quota: 1 });
    await post(plain.server.socket, ask("one"));
    const refused = await post(plain.server.socket, ask("two"));
    expect(refused.status).toBe(429);
    expect(refused.text).toContain("usage quota");
    expect((await pccHealth(plain.server.socket)).pcc?.quota?.limit_reached).toBe(true);
    expect(plain.fake.calls).toHaveLength(1);

    const streamed = live({ quota: 1, quotaStyle: "in-stream" });
    await post(streamed.server.socket, ask("one"));
    const inStream = await post(streamed.server.socket, ask("two"));
    expect(inStream.status).toBe(200);
    expect(inStream.text).toStartWith('data: {"error"');
  });

  test("keeps home-folder paths and the key on this Mac", async () => {
    const { fake, server } = live();
    await post(server.socket, ask(`see ${homedir()}/notes.txt`));
    await post(server.socket, ask(`the key is ${KEY}`));
    expect(fake.calls).toHaveLength(0);
    expect(server.requests.map((item) => item.outcome)).toEqual(["blocked", "blocked"]);
  });

  test("a provider fault is never worded like a PCC refusal, quota, or rate limit", async () => {
    const { fake, server } = live();
    const leaky = () => new Response(`bad key ${KEY}, quota, rate limit`, { status: 401 });
    fake.failNext(leaky);
    const reply = await post(server.socket, ask("hello"));
    expect(reply.text).toContain("PCC stand-in: the provider rejected the API key");
    expect(reply.text).not.toContain(KEY);
    expect(reply.text).not.toMatch(
      /refus|declin|guardrail|quota|usage limit|rate limit|context window|concurrent/i,
    );
    expect(server.requests[0]?.outcome).toBe("failed");
  });

  test("uses fm serve's own wording, which fm-server reads as the right failure", async () => {
    const kinds = Object.entries(FM_ERRORS).map(([name, text]) => [
      name,
      AfmError.classify(new Error(text)).kind,
    ]);
    expect(Object.fromEntries(kinds)).toEqual({
      overflow: "contextOverflow",
      quota: "pccQuotaExceeded",
      guardrail: "guardrailViolation",
      refusal: "refusal",
    });
    const { fake, server } = live({ refuse: () => "refusal" });
    expect((await post(server.socket, ask("hello"))).text).toContain(FM_ERRORS.refusal);
    expect(fake.calls).toHaveLength(0);
  });

  test("notices thinking written into the answer, with no reasoning tokens reported", async () => {
    const { fake, server } = live();
    const say = (content: string) =>
      fake.failNext(() => Response.json({ choices: [{ message: { content } }] }));
    for (const text of ["<thought>* Multiply", "<think>\nhm</think>391", "<think>\n</think>391"]) {
      say(text);
      await post(server.socket, ask("17*23?"));
    }
    expect(server.requests.map((item) => item.thinking)).toEqual([true, true, false]);
  });

  test("puts back a tool call that the host dropped from the text", async () => {
    const { fake, server } = live();
    const say = (raw: string, message: Record<string, unknown> = { content: null }) =>
      fake.failNext(() =>
        Response.json({
          choices: [{ message, logprobs: { content: [{ token: raw }] } }],
          usage: { completion_tokens_details: { reasoning_tokens: 2 } },
        }),
      );
    const empty = "<|channel>thought\n<channel|>";
    say(`${empty}<|tool_call>call:read_file({"path": "a.ts"})<tool_call|><|tool_response>`);
    say('<|tool_call>call:read_file{path:<|"|>a.ts<|"|>}<tool_call|>');
    say("", {
      content: null,
      tool_calls: [{ function: { name: "read_file", arguments: '{"path":"a.ts"}' } }],
    });
    // As Gemma wrote it on 2026-12-30.
    say(
      String.raw`<|tool_call>call:{"tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "read_file", "arguments": "{\"path\": \"a.ts\"}"}}]}<tool_call|><|tool_response>`,
    );
    for (let index = 0; index < 4; index += 1) {
      const { text } = await post(server.socket, { ...ask("read it"), stream: false });
      const { content } = JSON.parse(text).choices[0].message;
      const [call] = ToolCallHandler.detectToolCall(content) ?? [];
      expect([call?.name, JSON.parse(call?.argumentsString ?? "null")]).toEqual([
        "read_file",
        { path: "a.ts" },
      ]);
    }
    say('<|tool_call>call:read_file({"path": )<tool_call|>');
    say("<|channel>thought\nLet me see<channel|>42", { content: "42" });
    await post(server.socket, ask("broken"));
    await post(server.socket, ask("thinks"));
    expect(server.requests.map((item) => [item.rebuiltCall, item.empty, item.thinking])).toEqual([
      [true, false, false],
      [true, false, false],
      [true, false, false],
      [true, false, false],
      [false, true, false],
      [false, false, true],
    ]);
    expect(summarize(server.requests, undefined).totals.rebuiltCalls).toBe(4);
  });

  test("restores every empty reply the full sweep recorded, from the exact raw text", async () => {
    const { fake, server } = live({}, new SpendGuard(40, 5));
    for (const { written } of GEMMA_EMPTY_REPLIES) {
      fake.failNext(() =>
        Response.json({
          choices: [{ message: { content: null }, logprobs: { content: [{ token: written }] } }],
          usage: { completion_tokens_details: { reasoning_tokens: 0 } },
        }),
      );
      const { text } = await post(server.socket, { ...ask("do the task"), stream: false });
      const { content } = JSON.parse(text).choices[0].message;
      const calls = ToolCallHandler.detectToolCall(content) ?? [];
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expect(call.name).toMatch(/^(write_file|bash|read_file|web_fetch)$/);
        expect(() => JSON.parse(call.argumentsString)).not.toThrow();
      }
    }
    // Every restore is still counted, so the summary's caveat keeps its numbers.
    expect(server.requests.every((item) => item.rebuiltCall && !item.empty)).toBe(true);
    expect(summarize(server.requests, undefined).totals.rebuiltCalls).toBe(
      GEMMA_EMPTY_REPLIES.length,
    );
  });

  test("reads the sweep's three marker variants as the calls Gemma wrote", () => {
    const byShape = (needle: string) =>
      GEMMA_EMPTY_REPLIES.filter(({ written }) => written.includes(needle));
    const read = (written: string) => JSON.parse(callsAsText(undefined, written) ?? "null");

    // `call:tool(s):read_file({...})` — native format with a tool(s) prefix (6 of 11).
    for (const { written } of byShape("call:tool(s):")) {
      const parsed = read(written);
      expect(parsed.tool_calls).toHaveLength(1);
      expect(parsed.tool_calls[0].function).toEqual({
        name: "read_file",
        arguments: '{"path":"src/core/parser.ts"}',
      });
    }

    // `call:tool_calls:{...}` — the asked-for JSON under a label (4 of 11), with
    // or without an empty thought-channel prefix. Whole envelopes pass through
    // verbatim; the one missing its function-closing brace is closed only because
    // the single added brace makes it parse with every call intact.
    for (const { written } of byShape("call:tool_calls:{")) {
      const restored = callsAsText(undefined, written) ?? "";
      const original = /\{"tool_calls"[\s\S]*\}(?=<tool_call\|>)/.exec(written)?.[0] ?? "";
      const broken = (() => {
        try {
          JSON.parse(original);
          return false;
        } catch {
          return true;
        }
      })();
      expect(restored).toBe(broken ? original.replace(/"\}\]\}$/, '"}}]}') : original);
      const parsed = JSON.parse(restored);
      expect(parsed.tool_calls.length).toBeGreaterThan(0);
      for (const call of parsed.tool_calls) {
        expect(() => JSON.parse(call.function.arguments)).not.toThrow();
      }
    }

    // `call:tool_calls":[...]` — the malformed one (1 of 11): a stray quote after
    // the label and no opening brace, but the array itself parses whole, so the
    // calls are unambiguous.
    const [malformed] = byShape('call:tool_calls":[');
    const parsed = read(malformed?.written ?? "");
    expect(parsed.tool_calls).toHaveLength(1);
    expect(parsed.tool_calls[0].function.name).toBe("read_file");
    expect(JSON.parse(parsed.tool_calls[0].function.arguments)).toEqual({
      path: "src/core/parser.ts",
    });

    // An array that does NOT parse whole stays un-restored: no guessing at a repair.
    expect(
      callsAsText(
        undefined,
        '<|tool_call>call:tool_calls":[{"id": "call_x", "type": "function", "function": {"name": "read_file", "arguments": "{\\"path\\": <tool_call|>',
      ),
    ).toBeUndefined();
    // Same for an array whose entries lack a usable function.
    expect(
      callsAsText(undefined, '<|tool_call>call:tool_calls":[{"id": "call_x"}]<tool_call|>'),
    ).toBeUndefined();
    expect(callsAsText(undefined, "<|tool_call>call:tool_calls:[]<tool_call|>")).toBeUndefined();
    // An envelope broken in more than the one recorded way is not repaired either.
    expect(
      callsAsText(
        undefined,
        '<|tool_call>call:tool_calls:{"tool_calls": [{"id": "call_x", "function": {"name": "bash", "arguments": "{\\"command\\": <tool_call|>',
      ),
    ).toBeUndefined();
  });

  test("flags a reply without text and keeps what came instead", async () => {
    const { fake, server } = live();
    const message = { content: null, refusal: "odd field" };
    fake.failNext(() => Response.json({ choices: [{ message, finish_reason: "stop" }] }));
    await post(server.socket, ask("read it"));
    await post(server.socket, ask("hello"));
    const [empty, normal] = server.requests;
    expect(empty).toMatchObject({ outcome: "answered", empty: true });
    expect(empty?.oddReply).toContain("odd field");
    expect(normal).toMatchObject({ empty: false, oddReply: undefined });
    expect(summarize(server.requests, undefined).lines.join("\n")).toContain(
      "1 replies had no text",
    );
  });

  test("retries a busy provider and counts every try against the cap", async () => {
    const { fake, guard, server } = live({}, new SpendGuard(2, 5));
    fake.failNext(() => new Response("", { status: 503 }));
    expect((await post(server.socket, ask("hello"))).status).toBe(200);
    expect(guard.requests).toBe(2);
    expect((await post(server.socket, ask("again"))).text).toContain("cap of 2 requests");
    expect(fake.calls).toHaveLength(2);
    expect((await pccHealth(server.socket)).pcc?.available).toBe(false);
  });

  test("stops before a request that could pass the spending limit", async () => {
    const { fake, server } = live({}, new SpendGuard(20, 0.01));
    expect((await post(server.socket, ask("hello"))).text).toContain("spending limit");
    expect(fake.calls).toHaveLength(0);
  });
});

describe("record and replay", () => {
  function recorder(dir: string, now?: () => number) {
    const pcc = startFakeFmServe(() => "real words");
    cleanups.push(() => pcc.stop());
    const store = new RecordingStore(join(dir, "recordings"));
    const ledger = new PccLedger(join(dir, "ledger"), now);
    const server = standIn({
      backend: { mode: "record", store, guard: new SpendGuard(20), ledger, macosBuild: "TEST1" },
      upstreamSocket: pcc.env.FM_SERVE_ANYWHERE_SERVE_SOCK,
    });
    return { pcc, ledger, server };
  }

  test("replays the recorded bytes, and fails on a prompt it has not seen", async () => {
    const dir = tempDir();
    const { pcc, ledger, server } = recorder(dir);
    expect(await throughClient(server.env, true)).toBe("real words");
    expect(pcc.calls).toHaveLength(1);
    expect(ledger.remaining()).toBe(APPROVED_PCC_PROMPTS.perDay - 1);

    const replay = standIn({
      backend: { mode: "replay", store: new RecordingStore(join(dir, "recordings")) },
      upstreamSocket: pcc.env.FM_SERVE_ANYWHERE_SERVE_SOCK,
    });
    expect(await throughClient(replay.env, true)).toBe("real words");
    // A whole reply was never recorded, only a streamed one.
    expect(await throughClient(replay.env, false)).toContain("no recorded PCC reply");
    expect(pcc.calls).toHaveLength(1);
    expect(replay.requests[1]?.outcome).toBe("no recording");
  });

  test("does not keep an outage", async () => {
    const dir = tempDir();
    const { pcc, server } = recorder(dir);
    pcc.failWith("usage quota has been reached");
    await post(server.socket, ask("hello"));
    expect(existsSync(join(dir, "recordings"))).toBe(false);
    expect(worthRecording(500, "Guardrail tripped")).toBe(true);
    expect(worthRecording(200, 'data: {"choices":[]}\n\n')).toBe(false);
    expect(worthRecording(200, 'data: {"error":{"message":"quota"}}\n\ndata: [DONE]\n\n')).toBe(
      false,
    );
  });

  test("the ledger holds real PCC to the approved prompts across runs", () => {
    const path = join(tempDir(), "ledger");
    let now = Date.parse("2026-12-31T16:58:51Z"); // 11:58:51 EST Dec 31
    const spendAll = () => {
      let sent = 0;
      while (new PccLedger(path, () => now).spend()) sent += 1;
      return sent;
    };
    expect(spendAll()).toBe(20);
    // Still Dec 31 EST at 23:59:59 local: no fresh allowance yet.
    now = Date.parse("2027-01-01T04:59:59Z");
    expect(spendAll()).toBe(0);
    // Midnight EST (05:00Z Jan 1): a fresh day, and the 40-prompt total still binds.
    now = Date.parse("2027-01-01T05:00:00Z");
    expect(spendAll()).toBe(20);
    // Lifetime total of 40 is now used up; later days stay closed.
    now = Date.parse("2027-01-03T05:00:00Z");
    expect(spendAll()).toBe(0);
  });

  test("sends nothing to PCC once the approved prompts are used", async () => {
    const dir = tempDir();
    const ledger = new PccLedger(join(dir, "ledger"));
    while (ledger.spend());
    const { pcc, server } = recorder(dir);
    expect((await post(server.socket, ask("hello"))).status).toBe(500);
    expect(pcc.calls).toHaveLength(0);
  });
});

describe("hosts", () => {
  const upstream = (headers: Record<string, string>, body = {}) =>
    readUpstream(body, new Headers(headers), "gateway/auto/some-model");

  test("a gateway naming only itself leaves the host unknown", () => {
    const check = checkHosts([upstream({ "x-gate-provider": "gateway", "x-gate-route": "17" })]);
    expect(check).toMatchObject({ changed: false, unknown: 1 });
    expect(checkHosts([upstream({ "x-gate-upstream": "host-a" })]).unknown).toBe(0);
    expect(checkHosts([upstream({}, { system_fingerprint: "fp1" })]).unknown).toBe(0);
  });

  test("notices a change of host, model, or fingerprint", () => {
    const first = upstream({}, { provider: "A" });
    expect(checkHosts([first, first]).changed).toBe(false);
    expect(checkHosts([first, upstream({}, { provider: "B" })]).changed).toBe(true);
    expect(checkHosts([first, upstream({}, { provider: "A", model: "other" })]).changed).toBe(true);
  });

  test("keeps the gateway's request ID and drops anything like a credential", () => {
    const kept = upstream({ "x-gate-route": "17", "x-api-key": "s", "set-cookie": "s" });
    expect(kept.headers).toEqual({ "x-gate-route": "17" });
  });
});

describe("spread", () => {
  const run = (...lines: string[]): RunScores =>
    new Map(lines.flatMap((line) => [readRow(line)].filter((row) => row !== undefined)));

  test("reads scored rows and skips the rest", () => {
    expect(readRow("a-case    virtualize known     1474     0   4751 text")).toEqual([
      "a-case virtualize",
      { passed: 0, of: 1 },
    ]);
    expect(readRow("b-case   compact/lite        2/3     2     0     answer")).toEqual([
      "b-case compact/lite",
      { passed: 2, of: 3 },
    ]);
    expect(readRow("b-case   compact/lite     interrupted, not scored")).toBeUndefined();
    expect(readRow("b-case   compact/lite      ERROR     -     -")).toBeUndefined();
    expect(readRow("off: 0/10 passed, avg 620 prompt tokens")).toBeUndefined();
  });

  test("shows the range, and leaves rows missing from a run out of the totals", () => {
    const rows = rowSpread([
      run("x compact/lite 2/3 2", "y compact/lite 1/2 0"),
      run("x compact/lite 0/3 2"),
    ]);
    expect(rows.map((row) => [row.name, row.low, row.high])).toEqual([
      ["x compact/lite", 0, 2],
      ["y compact/lite", 1, 1],
    ]);
    expect(modeSpread(rows)).toMatchObject([{ name: "compact/lite", low: 0, high: 2 }]);
  });
});

describe("configuration", () => {
  test("rejects a key in the file and plain http to another host", () => {
    const model = { id: "m", inputPerMTok: 1, outputPerMTok: 1 };
    const models = { main: model, second: model };
    expect(() => parseConfig({ baseUrl: "https://a.example", apiKey: "x", models })).toThrow(
      "remove the API key",
    );
    for (const host of ["a.example", "8.8.8.8", "172.32.0.1", "[2001:db8::1]"]) {
      expect(() => parseConfig({ baseUrl: `http://${host}/v1`, models })).toThrow("https://");
    }
    for (const host of ["127.0.0.1:3425", "localhost", "192.168.1.9", "10.0.0.2", "mac.local"]) {
      expect(parseConfig({ baseUrl: `http://${host}/v1`, models }).baseUrl).toContain(host);
    }
    expect(() => parseConfig({ baseUrl: "https://a.example", models: {} })).toThrow("main.id");
  });

  test("key, prices, and second model are optional, but half a price is an error", () => {
    const models = { main: { id: "m" } };
    expect(parseConfig({ baseUrl: "https://a.example", models })).toEqual({
      baseUrl: "https://a.example",
      apiKeyEnv: undefined,
      models: {
        main: { id: "m", inputPerMTok: undefined, outputPerMTok: undefined, extraBody: {} },
        second: undefined,
      },
    });
    const half = { main: { id: "m", inputPerMTok: 1 } };
    expect(() => parseConfig({ baseUrl: "https://a.example", models: half })).toThrow(
      "both prices",
    );
  });

  test("a new config is private, ignored by git, and usable as it is", () => {
    const home = join(tempDir(), "home");
    const { path } = initConfig(home);
    expect(readFileSync(join(home, ".gitignore"), "utf8")).toBe("*\n");
    expect(parseConfig(JSON.parse(readFileSync(path, "utf8"))).baseUrl).toBe(
      "http://127.0.0.1:3425/v1",
    );
    writeFileSync(path, "kept");
    expect(initConfig(home).created).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("kept");
  });

  test("the key is removed from the child, whatever variable holds it", () => {
    expect(childEnv({ A: "1", MY_KEY: KEY, COPY: `Bearer ${KEY}`, NONE: undefined }, KEY)).toEqual({
      A: "1",
    });
  });

  test("checks the command line", () => {
    expect(parseCommandLine(["--model", "second", "--", "echo", "--yes"])).toMatchObject({
      role: "second",
      yes: false,
      command: ["echo", "--yes"],
    });
    expect(() => parseCommandLine(["--max-cost", "0"])).toThrow("positive");
    expect(() => parseCommandLine(["--mode", "pcc"])).toThrow("live, replay, record");
  });
});

describe("runner", () => {
  async function run(args: string[], env: Record<string, string> = {}, edit = {}) {
    const fake = startFakeProvider();
    cleanups.push(() => fake.stop());
    const home = tempDir();
    writeFileSync(join(home, "config.json"), JSON.stringify({ ...config(fake.baseUrl), ...edit }));
    const child = Bun.spawn(["bun", "test/support/pcc-stand-in/run.ts", ...args], {
      cwd: ROOT,
      env: { ...process.env, PCC_STAND_IN_HOME: home, ...env } as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { fake, home, out: out + err, code: await child.exited };
  }

  test("prints the cap and the cost, and sends nothing without --yes", async () => {
    const { fake, home, out, code } = await run(["--set", "full"], { PCC_STAND_IN_API_KEY: KEY });
    expect(out).toMatch(/Requests\s+about \d+, at most \d+/);
    expect(out).toMatch(/Estimated cost\s+about \$\d/);
    expect(out).toContain("Nothing was sent");
    expect(out).not.toContain(KEY);
    expect(code).toBe(0);
    expect(fake.calls).toHaveLength(0);
    expect(existsSync(join(home, "results"))).toBe(false);
  });

  test("without a price it counts requests and tokens, and refuses a cost limit", async () => {
    const edit = { apiKeyEnv: null, models: { main: { id: "some/model" } } };
    const plan = await run(["--repeat", "3"], {}, edit);
    // Worst case includes the extra unusable-reply retry per virtualize turn
    // added with the token-budget fit work (77 per pass × 3 repeats).
    expect(plan.out).toMatch(/Requests\s+about 63, at most 231/);
    expect(plan.out).toMatch(/Tokens\s+about [\d,]+ in, [\d,]+ out/);
    expect(plan.out).toContain("price unknown");
    expect(plan.out).not.toContain("$");
    expect((await run(["--max-cost", "1"], {}, edit)).out).toContain("--max-requests");
    expect((await run(["--model", "second"], {}, edit)).out).toContain("no second model");
  });

  test("refuses to start without a key", async () => {
    const { out, code } = await run(["--yes"], { PCC_STAND_IN_API_KEY: "" });
    expect(out).toContain("NOT SET");
    expect(code).toBe(2);
  });

  test("labels every line, hides the key from the command, and saves the result", async () => {
    const script = `
      const body = JSON.stringify({ model: "pcc", messages: [{ role: "user", content: "hi" }], stream: false });
      const reply = await fetch("http://localhost/v1/chat/completions",
        { unix: process.env.FM_SERVE_ANYWHERE_SERVE_SOCK, method: "POST", body });
      console.log((await reply.json()).choices[0].message.content);
      console.log("key visible: " + JSON.stringify(process.env).includes("must-not-leak"));`;
    const { fake, home, out, code } = await run(["--yes", "--", "bun", "-e", script], {
      PCC_STAND_IN_API_KEY: KEY,
    });
    expect(out).toContain(`[STAND-IN some/model, uncalibrated] ${FAKE_REPLY}`);
    expect(out).toContain("[STAND-IN some/model, uncalibrated] key visible: false");
    expect(code).toBe(0);
    expect(fake.calls).toHaveLength(1);
    const [result = ""] = readdirSync(join(home, "results"));
    const saved = readFileSync(join(home, "results", result, "summary.json"), "utf8");
    expect(JSON.parse(saved)).toMatchObject({ standIn: true, answered: 1, unusable: 0 });
    expect(saved).not.toContain(KEY);
  });
});

test("paced replies take longer for the larger pcc prompts", () => {
  expect(Math.round(pccDelayMs(18_014, 0) / 1000)).toBe(9);
  expect(Math.round(pccDelayMs(26_051, 0) / 1000)).toBe(12);
});

test("the summary says when rows are not results", () => {
  const base = { promptTokens: 0, completionTokens: 0, costUsd: 0, ms: 0 };
  const summary = summarize([{ ...base, outcome: "failed", detail: "status 503" }], "cap");
  expect(summary.unusable).toBe(1);
  expect(summary.lines.join("\n")).toContain("STOPPED EARLY: cap");
  expect(summary.lines.join("\n")).toContain("status 503");
});

test("nothing that ships mentions the stand-in", () => {
  const files = (dir: string): string[] =>
    readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" }).map((name) =>
      join(dir, name),
    );
  const shipped = [...files("src"), ...files("bin"), "scripts/release.js", "README.md"];
  const mentions = shipped
    .filter((name) => /\.(ts|js|md|sh)$/.test(name))
    .filter((name) => /stand-in|PCC_STAND_IN/i.test(readFileSync(join(ROOT, name), "utf8")));
  expect(mentions).toEqual([]);
  const { files: published } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  expect(published).toEqual(["dist", "bin/fm-server-server.js", "README.md"]);
});
