# fm-server

An OpenAI-compatible HTTP API for Apple Foundation Models on Apple Silicon Macs. Embed `fm-server` in a Node.js or Bun application, or install its Homebrew service to expose the API on localhost.

This package is a server/API library. It does not ship a general-purpose CLI. The small Homebrew-only launcher starts the service and supports no subcommands.

## Requirements

- macOS 26 or later
- Apple Silicon
- Node.js 20+ or Bun 1+
- Apple Intelligence enabled for on-device inference
- macOS 27+ for Private Cloud Compute (PCC)

## Install

Add the package to an application:

```sh
pnpm add fm-server
```

The package is published for macOS ARM64. It includes the native Foundation Models SDK dependency.

To install the managed background service with Homebrew:

```sh
brew tap tariqwest/tap
brew install fm-server
brew services start fm-server
```

The service binds to `127.0.0.1:11434` by default. It reads `FM_SERVER_HOST`, `FM_SERVER_PORT`, and `FM_SERVER_TOKEN`; authentication is disabled if no token is configured. Use `brew services stop fm-server` to stop it.

## Use as a library

Start an HTTP server in your application:

```typescript
import { startServer } from "fm-server";

const server = await startServer({
  host: "127.0.0.1",
  port: 11434,
  token: process.env.FM_SERVER_TOKEN,
});

// On application shutdown:
await server.stop();
```

`token` is optional. When set, clients must send it as a bearer token. `/health` remains available without authentication.

You can also mount the Hono app in an HTTP stack of your choice:

```typescript
import { createApp, InferenceService } from "fm-server";

const inference = InferenceService.create();
const app = createApp({ inference, token: process.env.FM_SERVER_TOKEN });

// app.fetch accepts a Request and returns a Response.
```

### Server options

| Option | Default | Description |
| --- | --- | --- |
| `host` | `127.0.0.1` | Bind address passed to the Node HTTP server. |
| `port` | `11434` | Listen port. |
| `token` | `null` | Bearer token requirement; `null` or omitted disables authentication. |
| `useSdkForSystem` | `false` | Route `system` requests through the on-device SDK instead of the `fm-serve` backend. |
| `contextWindow` | per-model (`system` 4k/8k, `pcc` `32768`) | Global override for every model's context window. When omitted, budgeting and `/v1/models` use the live per-model windows. |
| `contextMaxRecentTurns` | `4` for `compact` and automatic routing; unset for `virtualize` | Maximum recent user/assistant turns to retain. `virtualize` keeps what fits the token budget; setting this adds an upper limit. Override with `FM_SERVER_CONTEXT_MAX_RECENT_TURNS`. |
| `contextOutputReserve` | `512` | Output tokens reserved when `max_tokens` is not provided. |
| `contextCompression` | `off` | Pre-budget prompt compression: `off`, `lite` (whitespace/duplicate cleanup), or `filler` (lite + filler phrasing removal). Override per request with `x_context_compression`. |
| `contextCacheDir` | macOS `~/Library/Caches/fm-server` | Persistent CCR blobs and FTS index. Override with `FM_SERVER_CONTEXT_CACHE_DIR` or `XDG_CACHE_HOME`. |
| `contextMaxRamMb` | `85` | Maximum in-memory artifact cache. |
| `contextMaxDiskMb` | `300` | Maximum persistent artifact size; oldest artifacts are evicted first. |
| `contextWatermarkRatio` | `0.68` | Share of the input budget that `virtualize` fills with older turns and memory excerpts. The rest stays free for hidden hops and for the tool results of the current exchange. |
| `contextMaxInternalHops` | `4` | Maximum hidden `ccr_inspect` / `memory_search` hops on the virtualize route. |
| `mcpServers` | `[]` | Local stdio MCP servers whose tools are made available to requests. |
| `debug` | no-op | Optional debug log callback. |

## Inference backends

The accepted model IDs are `system`, `pcc`, and the pseudo-model `auto` (see [Automatic routing](#automatic-routing)). `system` and `pcc` both use the `fm-serve` backend (`fm-serve-anywhere`, which exposes `fm serve` outside Apple's official Terminal.app) by default, forwarding each request to its matching underlying model (`system` or `pcc`); the requested model ID is preserved in API responses. Set `useSdkForSystem: true` in `startServer` or `createApp` to route `system` requests through the in-process `javascript-apple-fm-sdk` on-device backend. The `pcc` model runs on Apple's Private Cloud Compute service.

The `fm-serve` backend uses `fm-serve-anywhere` and Apple's `fm` command. Its `pcc` model invokes Apple's Private Cloud Compute service; that model requires macOS 27 or later, Apple Intelligence, and an eligible signed-in account.

## HTTP API

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health` | Unauthenticated liveness response with status, model ID, and package version. |
| `GET` | `/v1/models` | Lists the supported model IDs and request parameters. |
| `GET` | `/v1/quota-usage` | Reports per-model quota usage from `fm quota-usage`; optional `?model=system|pcc` filter. |
| `POST` | `/v1/chat/completions` | OpenAI-compatible chat completions, including server-sent event streaming. |

Example request (replace the token if authentication is enabled):

```sh
curl http://127.0.0.1:11434/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer YOUR_TOKEN' \
  -d '{
    "model": "system",
    "messages": [{"role": "user", "content": "Say hello."}]
  }'
```

Set `"stream": true` for server-sent event responses. Supported request options include `temperature`, `max_tokens`, `top_p` (`fm-serve` only), `seed`, `stream_options`, `tools`, `tool_choice`, `response_format` (`json_object` or `json_schema`), and `reasoning_effort` (`low`, `medium`, or `high`). Unsupported options and model IDs are rejected with `400`.

`reasoning_effort` matches `fm-serve-anywhere`: it is forwarded to `pcc` requests and omitted/ignored for `system` (including automatic routing's `system` attempts; an escalation to `pcc` sends it). Invalid values are rejected with `400`. On `fm-serve` routes, `response_format` is forwarded natively and normalized for compatibility (`text` is omitted, and a `json_schema` without an object schema gets `{}`) while `fm-serve-anywhere` sanitizes unsupported schema keywords; the on-device SDK route keeps its prompt-engineered formatting instructions.

Image input uses OpenAI `image_url` content parts. A request may include at most one image, with a non-empty `image_url.url` (the string is forwarded to `fm-serve-anywhere` as its opaque `image` option; it may be a data URI, URL, or path). Image input is supported on `fm-serve` routes, including `auto`, and is rejected with `400` on the on-device SDK route. Non-image requests keep the existing text-only behavior.

When a streamed reply fills the context window partway through, it ends with `finish_reason: "length"` and keeps the partial text. If the window overflows before any text, or the request is not streamed, the response is a `context_length_exceeded` error. Automatic routing (`auto`) tries another route on overflow instead. On `fm-serve`, `max_tokens` is a hard limit. It does not apply to hidden steps such as map-reduce notes, and a hidden retrieval call that it would cut off gets more room.

Quota usage is available as an OpenAI-style list:

```sh
curl http://127.0.0.1:11434/v1/quota-usage?model=pcc \
  -H 'Authorization: Bearer YOUR_TOKEN'
```

```json
{
  "object": "list",
  "data": [
    { "object": "quota_usage", "model": "pcc", "status": "available", "usage": "10%" }
  ]
}
```

`status` is `available`, `not_applicable` (for example the on-device model, which has no PCC quota), or `unavailable` (PCC needs an eligible Terminal-hosted context). Invalid model filters return `400`; a CLI failure returns `503` in the standard OpenAI error envelope. `getQuotaUsage()` from `fm-serve-anywhere` supplies the data, and the endpoint is protected by the same bearer-token authentication as the rest of `/v1`. `fm quota-usage` exits non-zero whenever a model cannot report usage and prints the reason on stdout, which `fm-serve-anywhere` discards; `createQuotaUsageService` therefore falls back to running the CLI itself, so `usage` carries the explanation (for example `unavailable (Private Cloud Compute is not available in this context. Please use the Terminal app.)`) instead of a bare `fm exited with code 1`.

Context budgeting is enabled by default. `GET /v1/models` advertises the same windows the next completion uses: `system` is the AFM 3 Core window reported by `javascript-apple-fm-sdk` `getContextSize()` when native bindings load (4096 on a 4k host, 8192 when the SDK reports 8k), otherwise 4096; `pcc` is 32,768. Compact, none, and virtualize all budget against that per-model window, so a `system` prompt that exceeds 4096 minus the output reserve is rejected with `400` instead of being sent to AFM 3 Core as if it had 32k. A global `contextWindow` option (or the same field on `createApp` / `startServer`) still wins for every model, which keeps tests able to pin a smaller window. `pcc` virtualize reserves 6,000 output tokens in the agent eval harness; regular requests reserve `max_tokens` when supplied, otherwise 512. `fm-serve` token usage is counted by `fm count-tokens`, which the library documents as system-model only, so PCC counts are an approximation of that tokenizer; if counting fails, the request is rejected rather than falling back to an estimate. Per-request extensions: `x_context_strategy` (`compact`, `none`, or `virtualize`), `x_context_max_turns`, `x_context_output_reserve`, `x_context_compression` (`off`, `lite`, `filler`, or `ccr`), `x_session_id`, and `x_route` (`explicit` or `auto`). `virtualize` currently requires the `fm-serve` backend and stores old context/tool outputs in a local SQLite FTS5-backed cache, applies deterministic CLI-output reductions, and proactively expands matching context. It decides what to keep by counting tokens against the window minus the output reserve, system text, and tool schemas. The latest user message always stays, and so does the newest tool call of the current exchange with its results, shortened if they are too large. Older turns stay while there is room; the rest move to session-scoped artifacts that the prompt lists by id. A tool call and its results are always kept, shortened, or stored together. If even that minimum is too large, the request is rejected with `400`. When something was left out, the first prompt keeps about a third of a small budget, or at least 1,024 tokens of a larger one, free for hidden hops. `x_context_max_turns` applies to `compact` only. Virtualize uses the same `Session` path as compact, so `stream: true`, request abort, MCP-injected tools, and the OpenAI error envelope match the compact route. On virtualize, the server injects private `ccr_inspect` and `memory_search` schemas into the model prompt, executes those calls against the local CCR store, and may re-prompt up to `contextMaxInternalHops` times inside one HTTP turn. Clients never receive those internal tool names. Streaming responses emit SSE comments (`: hop=N`) while a hidden hop is in flight. The `ccr` compression label selects this virtualization-oriented handling and does not independently rewrite messages. The two retrieval tools are offered only when something stored for the session was left out of the prompt, so a history that already fits is sent once without them. Notes in proactive memory are marked as older than the retained turns and ordered oldest first, so a superseded figure reads as older than its correction. An identical retrieval call is answered with a note that the result is already in the prompt; if the model only repeats itself, one final request omits the retrieval tools, and a further repetition returns a `500` `server_error` instead of spending the remaining hops. The window's output reserve is passed to the backend as `maxTokens` when the client sets no `max_tokens`, so a reply cannot consume the input budget (fm-serve-anywhere 2.1 forwards it as the model's output limit). Known limit: about 12,000 characters of tool schemas already fill a 4k `system` window, so such a request can return `400`.

One `ccr_inspect` call returns at most 12,000 characters, cut at the last full line. A single line longer than that continues by character `offset`, so every part of a one-line JSON artifact can be reached. When a result is cut, the model is told which range it has, the exact call that fetches the rest, and how many calls are left. On explicit requests, older results are replaced by a stub that names the artifact and range before the newest one is shortened, and every hop stays inside the window minus the output reserve. Four hops still limit how far paging gets: in a 4,096-token window with the default reserve, about 15,000 characters of timestamped logs, 25,000 of compact JSON, or 34,000 of plain prose (measured with `fm count-tokens`). Past that, only a `query` search reaches the text, and the notice says so.

A virtualize reply is never an empty success. If the model writes a retrieval call that cannot be read, it gets one retry with a short correction. If that fails too, an explicit request returns a `500` `server_error`, and `auto` moves on as described below. A call that is complete except for its closing brackets is run as it is. An overflow reported by `fm serve` returns `400` `context_length_exceeded`. A model refusal returns `200` with `finish_reason: "content_filter"` and the text in `message.refusal`.

CCR artifacts are scoped by session. Send `x-session-id` (or body `x_session_id`) so concurrent agent clients cannot search or inspect each other's hashes. When neither is set, the server hashes the first system+user pair; if that pair is missing, it uses a process-default session and logs a warning.

Agent recipe for a long tool loop on PCC:

```json
{
  "model": "pcc",
  "stream": true,
  "tools": ["...client tools..."],
  "x_context_strategy": "virtualize",
  "x_context_compression": "ccr"
}
```

Use `"model": "system"` for cheap on-device loops that fit 4k/8k after virtualize. Copy-paste streaming virtualize:

```sh
curl http://127.0.0.1:11434/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer YOUR_TOKEN' \
  -H 'x-session-id: agent-session-1' \
  -d '{
    "model": "pcc",
    "stream": true,
    "messages": [{"role": "user", "content": "Inspect the failing build log and patch the bug."}],
    "tools": [{"type": "function", "function": {"name": "read_file", "parameters": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}}}],
    "x_context_strategy": "virtualize",
    "x_context_compression": "ccr"
  }'
```

### Automatic routing

`"model": "auto"` is `system` with PCC escalation turned on. It needs no `x_` fields, so any OpenAI client can use it:

```sh
curl http://127.0.0.1:11434/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer YOUR_TOKEN' \
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "Summarize the failing build log."}]
  }'
```

Automatic routing is opt-in because it can send a request to Private Cloud Compute and spend its quota. `"model": "system"` without `x_route: "auto"` never calls or probes PCC. The `model` field of the response, and of every streamed chunk, names the model that answered (`system` or `pcc`).

1. The request is prepared with the `virtualize` strategy and runs on `system` when it fits.
2. It moves to `pcc` when the prepared prompt or a hidden retrieval result does not fit `system`, when hidden hops run out, when the latest user message names three or more distinct files, when `system` reports an overflow, or when `system` returns an empty reply or an invalid tool call twice in a row. An invalid call is one that does not parse, names an unknown function, or fails the required-key and top-level type checks of its schema. A retrieval result that is too large for the tier is never shortened here, as it is for explicit requests; the request moves on instead.
3. If PCC is unavailable, over quota, or fails for a reason other than content policy, the request returns to `system`: unchanged when it fits, otherwise by map-reduce. It goes straight to map-reduce when PCC itself ran out of room or hops during retrieval. Map-reduce reads the session's spilled artifacts in full, including any that only a hidden hop found, extracts facts chunk by chunk, and answers from those facts. It makes up to 24 extraction calls per pass, so it is slower than a normal turn.
4. If map-reduce cannot cover the input, the client receives the reason PCC was refused: `429` for quota, `503` when PCC is unavailable, or `400` when the request exceeds the PCC window as well.

PCC availability comes from the `fm serve` health payload. After a quota error, automatic routing skips PCC until the reported `resets_at`, or for 15 minutes when there is none; a transient rate limit always uses 15 minutes. The cooldown is held in memory and does not affect explicit `pcc` requests.

`x_route: "auto"` turns on the same routing for a named model. With `"model": "system"` it is identical to `auto`; with `"model": "pcc"` it starts on PCC and keeps the `system` fallback. Automatic routing always uses the `fm-serve` backend, even when `useSdkForSystem` is set, and rejects the `compact` and `none` strategies with `400`. When neither `max_tokens` nor an output reserve is set, it reserves output by window: 1,100 tokens at 4k, 1,700 at 8k, and 6,000 on `pcc`. `usage` counts the tier that answered and leaves out abandoned attempts.

With `stream: true`, content is sent once routing settles. Until then the server emits SSE comments such as `: route=pcc`, `: hop=1`, and `: map=2/8`.

### Tool calling and MCP

Client-provided tool calls are returned in the OpenAI-compatible response for the client to execute. Optionally configure one or more stdio MCP servers with `mcpServers`; their tools are discovered and injected when the request does not provide tools, then executed by the server.

```typescript
await startServer({
  mcpServers: [
    { command: "python3", args: ["/path/to/mcp_server.py"] },
  ],
});
```

## Public exports

The package root exports `startServer`, `createApp`, `InferenceService`, `ModelProvider`, `toGenerationOptions`, `SdkErrorMapper`, `ModelBackend`, `ModelAvailability`, `AfmError`, `Session`, `McpStdioClient`, `makeContext`, and `VERSION`. See `src/server/index.ts` for the exact TypeScript signatures and types.

## Development

The repository uses pnpm for package management, TypeScript for the build, and Bun for tests.

```sh
pnpm install
pnpm run build
pnpm run typecheck
bun test
```

Useful focused test commands:

```sh
bun run test:unit
bun run test:e2e
bun run test:context-suite
bun run test:agent-replay
bun run test:overflow
bun run eval:context
bun run eval:agent
bun run eval:overflow # live long-history comparison on `system`
bun run eval:system   # both live scorecards on `system`
bun run eval:pcc      # both live scorecards on `pcc` (spends Apple ID quota)
```

`test:context-suite` runs the deterministic context-fidelity suite in `test/support/context-suite.ts`: needle retrieval at the head, middle, and tail of a long history, multiple spread facts, multi-hop tracing, aggregation, conflicting-fact recency, verbatim identifiers, abstention, and a realistic postmortem transcript. It asserts that facts survive `lite`/`filler` compression and stay reachable through virtualization and memory search, that absent information is never introduced, and that prepared context is reproducible. It needs no model access and runs in CI.

`eval:context` runs the same suite live through `/v1/chat/completions` for `off`, `lite`, `filler`, `virtualize` (streamed), and `virtualize-buffered`, printing per-case status, prompt tokens, hidden hops, latency, and an answer excerpt. `FM_SERVER_EVAL_MODEL` selects `system` (default) or `pcc`, and with it the window (`system` 4k/8k, `pcc` 32k). Hidden hops are counted from the `: hop=N` comments, so only the streamed virtualize row shows them. The run is skipped unless `FM_SERVER_EVAL=1` and fm-serve reports the requested model; use `FM_SERVER_EVAL_CASE=<id>` to narrow it and `FM_SERVER_EVAL_STRICT=1` to fail on unexpected misses. Statuses are `yes`, `no`, and `known`: `known` marks a documented limitation declared in the case's `knownGaps`, reported under "Known gaps" instead of failing the run, and flagged as a resolved gap once that mode starts passing. Known gaps today are `aggregation-vendors/virtualize` (all four Meridian rows reach the first prompt at the suite's settings, but `system` miscounts them or, when a turn cap evicts rows, repeats retrieval until the hop limit) and `recency-atlas-budget/virtualize` (`system` answers with the superseded figure from the memory block although the correction is in the retained turns; the memory heading now marks the notes as older). Treat results as a quality signal: the on-device model is small and occasionally answers the same prompt differently, and virtualization now adds little on short contexts (about 1.02–1.05x the plain prompt with this suite's two-turn cap, and 0.90–0.97x without a cap).

`test:agent-replay` runs the offline agent-context replay in `test/support/agent-eval/`. Seven recorded transcripts (buried build diagnostic, retry spec as the latest tool result and behind newer turns, decisive diff hunk among near-matches, repeated reads with one changed value, a short dense control, and paginated JSON triage) are posted through `/v1/chat/completions` with a stubbed backend that captures each prompt, so retention is measured on the payload rather than on model behaviour. Every case runs on four targets: `system` at 4,096 tokens (1,100 reserved for output), `system` at 8,192 (1,700), and `pcc` at 32,768 (6,000), with and without a cap of four recent turns. The stub refuses any call larger than the target's window, as `fm serve` does, so a fact counts only when the call carrying it would have been accepted. Token counts use an offline estimate fitted to live `system` counts (which averaged 1.47x characters/4, mostly from 64-character artifact ids), not characters/4. A case must keep its required facts, the injected tool schemas, and byte-identical output across runs, buffered and streamed, or match a gap documented for that target in `knownGaps`. A new gap fails the replay, and so does a documented gap that no longer reproduces.

All seven cases fit every window's input budget on all four targets. At 4k two cases have documented missing-fact gaps: `spec-evicted` loses one required fact (the 429 retry rule) to the tighter excerpts, and `json-triage` loses two of its three (`INC-8842` and `INC-8851`) because five pages compete for about 1,000 tokens of retrieved text beside the tool schemas. Both cases keep all facts at 8k and 32k. On `pcc` without a cap, first prompts grow to about 18,000 tokens because older turns stay verbatim while they fit; set `contextMaxRecentTurns` for shorter prompts.

`test:overflow` and `eval:overflow` cover histories that are about twice the 4k `system` window (measured with the fitted estimator, not characters/4): ten cases with a fact early, late, corrected, combined across turns, or inside an older/latest tool result, each with a filler-free control that proves the case is answerable. Modes are `control`, `compact/lite`, `virtualize` (buffered, no turn cap), and map-reduce called directly. The offline check runs a scripted reader that answers whenever the facts are in front of it and otherwise searches once with the question: every case must complete through spill and hidden hops, or fail with a gap documented in `test/support/agent-eval/overflow-child.ts` — compact dropping evicted facts without retrieval, one oversized latest tool result rejected with `400`, and a paraphrased multi-hop chain that needs a second, differently-worded search. A fact that reaches no prompt at all fails the check even where a gap is documented. The live scorecard compares the same cases on `system` only, repeats with rotated mode order (`FM_SERVER_EVAL_REPEATS`, default 3), excludes cases whose control fails half the time, and reports a paired sign-flip test of virtualize against lite and map-reduce.

`eval:system` and `eval:pcc` run both live scorecards in one process. Each prints how many model requests it plans to send, expected and worst case, before sending any. `pcc` draws on a daily allowance shared with everything else the Apple ID does. Apple does not publish its size, and it may be as low as about 45 prompts, so `pcc` defaults to a small `core` set. Every real `pcc` request, in any eval run, is written to a daily ledger on this Mac (in the harness's local, git-ignored folder, separate from the calibration ledger's file) that allows 100 requests per quota day (Apple's reported `resets_at` when the usage log has a report from the past 24 hours, otherwise midnight EST), across all eval runs together. Failed and refused requests count too, because PCC's own counting of them is unknown. The ledger stops the harness from being the limiter; it cannot create quota, so the per-row quota pre-flight check still applies:

| Set on `pcc` | Rows | Expected | Worst case |
|---|---|---|---|
| `core` (default) | three context cases (`off`, `virtualize`), `decisive-diff-hunk` (`compact/lite`, `virtualize/ccr`) | 21 | 77 |
| `full` | every case and mode | 298 | 930 |

The `core` rows run most informative first: the context suite before the agent loop, and each `virtualize` row before its comparison. When the cap or the quota stops a run, it prints `PARTIAL RESULTS` with the finished, interrupted, and unrun rows. An interrupted row is not scored.

The worst case uses every agent step, and on every virtualize turn all four hidden hops plus the one retry after an unusable reply. Expected counts assume efficient tool use and one hop per virtualize turn. Set `FM_SERVER_EVAL_SET=full` to run everything and `FM_SERVER_EVAL_MAX_REQUESTS` to set a per-run cap. On `pcc` the plan printout shows the per-run cap (the override, else 100), how much of the daily ledger is left, and the effective limit = min(per-run cap, remaining). When the remaining allowance is less than the run's expected plan, the run refuses before sending anything and prints the remaining count plus when the full allowance is free again. The cap counts every request at the fm-serve adapter, hidden hops included, writes each one to the ledger before it is sent, and refuses the next one past the effective limit. A `system` run also refuses any `pcc` request. Rate-limited requests are retried up to twice on `system` and never on `pcc`. `system` defaults to the full set with no cap and is never written to the ledger. The calibration/record budget is separate and unchanged: 20 prompts per quota day (same reset rule), 40 in total, in its own ledger file; recording runs additionally stop at whatever the eval ledger has left, so combined real-PCC spend stays within 100 a day.

Both scorecards end with a "Virtualize failures" section: for each failed row it gives the cause (such as overflow, guardrail block, refusal, hop limit, cut-off tool call, or wrong answer) and every model call's prompt token count and unmodified reply, hidden hops included. Set `FM_SERVER_EVAL_RECORD=<file>` to also append every row, with its full requests and raw replies, as JSON Lines.

`eval:agent` runs the live agent-loop matrix: six scenarios (build patch, web-fetched retry spec forward and reversed, JSON triage, seven-file signature migration, decisive diff hunk) across five pipeline modes (`none/off`, `compact/off`, `compact/lite`, `compact/filler`, `virtualize/ccr`). Each run is a real client loop against `/v1/chat/completions`: the client executes the returned tool calls in a sandboxed fixture workspace (allowlisted `bash` commands, path-guarded file tools, fixture `web_fetch`) and grades the resulting code or answer rather than the prose. The scorecard reports grade, the `seed` grade (checks that hold before any edit, so a run that never started is not mistaken for a partial pass), misses, termination, steps, invalid tool calls, hidden hops, overflow, peak and total prompt tokens (summed over a turn's hidden hops), latency, and per-turn estimated vs server token counts. `FM_SERVER_EVAL_MODEL` selects `pcc` (default) or `system` and also selects the matching context window (`system` 4k/8k, `pcc` 32768) unless a run passes an explicit override. `FM_SERVER_EVAL_CASE` narrows to one scenario, and `FM_SERVER_EVAL_STRICT=1` fails the run on any miss or error. It is skipped unless `FM_SERVER_EVAL=1` and fm-serve reports the requested model. A run also checks the `fm serve` quota state before every row and stops once the limit is reached or close. A skipped or failed run prints a quota context block built by `test/support/agent-eval/diagnostics.ts`: the `GET /v1/quota-usage` response, the CLI explanation that route recovers, and the `fm serve` health payload's `limit_reached`/`resets_at` fields.

The agent harness is a quality signal, not a benchmark: both available models are small and nondeterministic, each scenario has a bounded step budget, and tool execution is restricted to its fixture allowlist. Replay results are deterministic and can be asserted; live grades should be read as relative comparisons between pipeline modes on the same machine.

Plain `bun test` never contacts a live model. The e2e tests spawn the real server against a fake `fm serve`, and a preload (`bunfig.toml`) points everything else at a socket that does not exist. To add one short live request, run `FM_SERVER_E2E_MODEL=system bun run test:e2e`; `pcc` works too and spends Apple ID quota. The e2e tests skip when the native Foundation Models bindings are unavailable on the current machine.

## License

MIT
