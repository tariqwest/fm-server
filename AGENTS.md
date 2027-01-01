# AGENTS.md — fm-server

Guide for AI agents working in this repository.

## Project summary

**fm-server** is a single-package Node.js API server exposing Apple Foundation Models through an OpenAI-compatible HTTP interface built with Hono. This is a server/API package, not a general-purpose command-line application. Its minimal server-only launcher exists only for Homebrew service management and has no subcommands.

Two inference backends:

- **`fm-serve`** — Default route for both model IDs, `system` and `pcc`; provided by `fm-serve-anywhere`. The `pcc` model runs on Private Cloud Compute.
- **On-device SDK** — Optional route for `system` when configured with `useSdkForSystem: true`.

- **Repo:** https://github.com/tariqwest/fm-server
- **Package name:** `fm-server` (version in `package.json`)
- **Platform:** macOS 26+, Apple Silicon only (`package.json` `os`/`cpu` fields); PCC requires macOS 27+

## Architecture

```
src/server/
    app.ts        Hono routes: /health, /v1/models, /v1/quota-usage, /v1/chat/completions
    server.ts     @hono/node-server bootstrap (startServer)
    session/      Backend-dispatching session wrapper
    sdk/          javascript-apple-fm-sdk adapter (InferenceService, ModelProvider, …)
    fm-serve/     fm-serve-anywhere adapter (FmServeInferenceService)
    mcp/          stdio MCP tool injection
    validators/   Request validation (model acceptance, unsupported params)
    errors/       AfmError taxonomy → OpenAI wire format
```

### Inference path

```
HTTP request
  → ChatRequestValidator.validate()
  → ContextManager.makeContext()     # fold messages → (instructions, prompt)
  → Session.open(inference, backend, instructions)
       ├─ onDevice:
       │    → InferenceService.respond() | .stream()
       │    → javascript-apple-fm-sdk LanguageModelSession
       └─ fmServe:
            → FmServeInferenceService.respond() | .stream()
            → fm-serve-anywhere → fm serve / /usr/bin/fm CLI
  → Session.close()
```

### Session strategy

- **HTTP:** one session per `/v1/chat/completions` request (both backends)
- Multi-turn HTTP history is folded into text by `ContextManager` (Transcript API not yet wired)

### Streaming

- **On-device:** `javascript-apple-fm-sdk` `streamResponse()` yields cumulative snapshots. `InferenceService.stream()` converts to deltas via `snapshot.slice(prev.length)` before emitting SSE chunks.
- **fm-serve:** `fm-serve-anywhere`'s `respond()` with `stream: true` yields incremental text chunks directly, and `includeUsage: true` adds a last chunk with token usage. `countTokens` is the fallback when no usage is reported.
- **Overflow:** `Session.stream()` applies `StreamErrorResolver`, so a context overflow after partial text ends with `finish_reason: "length"`. Before any text it stays an error.

## Directory map

| Path | Purpose |
|------|---------|
| `src/server/app.ts` | Hono app factory, chat completion handler |
| `src/server/server.ts` | `startServer()`, MCP client wiring, shutdown |
| `src/server/index.ts` | Public exports (also `package.json` main) |
| `src/server/version.ts` | Package version (single source of truth from `package.json`) |
| `src/server/sdk/` | On-device SDK adapter layer (javascript-apple-fm-sdk) |
| `src/server/fm-serve/FmServeInferenceService.ts` | `fm-serve` adapter (fm-serve-anywhere) |
| `src/server/quota/QuotaService.ts` | `fm quota-usage` adapter for `/v1/quota-usage` |
| `src/server/router/escalation.ts` | Opt-in `system` → `pcc` escalation, PCC cooldown, and fallback |
| `src/server/context/map-reduce.ts` | Session-scoped map-reduce fallback on `system` |
| `src/server/session/Session.ts` | Backend-dispatching session wrapper |
| `src/server/session/ContextManager.ts` | Message folding → instructions + prompt |
| `src/server/validators/ChatRequestValidator.ts` | Model/param validation |
| `src/server/errors/AfmError.ts` | Error taxonomy + HTTP status mapping |
| `bin/fm-server-server.js` | Minimal server-only launcher for service packaging |
| `test/unit/` | Bun unit tests |
| `test/support/context-suite.ts` | Shared compression/virtualization prompt suite fixtures |
| `test/support/agent-eval/` | Agent tool harness: seeded fixtures, tool sandbox, live scenarios + graders, offline replay |
| `test/eval/` | Opt-in live scorecards: context suite and agent loop (require fm-serve) |
| `test/support/pcc-stand-in/` | Test-only stand-in for `pcc`: substitute model, or recorded PCC replies |
| `test/support/no-live-models.ts` | `bun test` preload that keeps plain runs off live models |
| `test/support/fake-fm-serve.ts` | Fake `fm serve` daemon for the HTTP e2e tests |
| `test/e2e/` | HTTP tests against a spawned server with a fake backend (require native SDK) |
| `scripts/release.js` | Release + Homebrew formula pipeline |

## Public API

Exported from `src/server/index.ts`, published as `fm-server`:

```typescript
import {
  startServer,
  createApp,
  InferenceService,
  ModelProvider,
  toGenerationOptions,
  SdkErrorMapper,
  Session,
  AfmError,
  ModelBackend,
  ModelAvailability,
  createQuotaUsageService,
  McpStdioClient,
  makeContext,
  VERSION,
} from "fm-server";
```


## Pinned sibling dependencies

| Package | Spec |
|---------|------|
| `javascript-apple-fm-sdk` | `https://github.com/tariqwest/javascript-apple-fm-sdk/releases/download/v0.1.0/javascript-apple-fm-sdk-0.1.0.tgz` |
| `fm-serve-anywhere` | `https://github.com/tariqwest/fm-serve-anywhere/releases/download/v2.0.0/fm-serve-anywhere-2.0.0.tgz` |

Release packaging vendors from `node_modules` (or optional path overrides).

## Commands

```bash
pnpm install          # installs pinned GitHub release tarballs
pnpm run build        # compile TypeScript to dist/
pnpm run typecheck
bun test              # unit and HTTP e2e tests
bun run test:unit     # unit tests only
FM_SERVER_E2E_MODEL=system bun run test:e2e # HTTP e2e plus one live request (system | pcc)
bun run test:e2e      # HTTP e2e only
bun run test:context-suite  # deterministic compression + virtualization fidelity suite
bun run test:agent-replay  # deterministic agent-transcript replay (offline)
bun run eval:context  # live context suite scorecard (requires fm-serve, FM_SERVER_EVAL=1)
bun run eval:agent    # live agent-loop matrix across strategies (requires fm-serve, FM_SERVER_EVAL=1)
bun run eval:system   # both live scorecards on system (4k/8k window)
bun run eval:pcc      # core live set on pcc (32k window; about 21 requests; 100/day ledger (Apple's reported reset when fresh ≤24 h, else midnight EST fallback) across all eval runs, stretch beyond it with no hard ceiling; paced to random 5-30 s intervals with escalating 429 backoff; passive limit experiment)
bun run calibrate:stand-in # compares a stand-in with real PCC on 40 frozen prompts; sends nothing without --send-to-pcc or --yes
bun run pcc:usage     # passive PCC quota-limit experiment report from .stand-in/pcc-usage.jsonl (read-only; --json)
bun run pcc:bridge    # Unix-socket proxy (/tmp/fm-serve-remote.sock) to a remote fm serve over HTTP (e.g. ssh -L 1976 + fm serve --port 1976 on a second Mac)
bun run eval:stand-in # same scorecards on a stand-in for pcc; prints cap and cost, sends nothing without --yes
bun run ci            # typecheck + bun test
pnpm run release      # GitHub release + Homebrew tap (requires gh auth)
```

HTTP e2e tests call `isNativeAvailable()` from `javascript-apple-fm-sdk` and skip when native bindings are unavailable. They spawn the real launcher against `test/support/fake-fm-serve.ts`, a stand-in `fm serve` on a private socket.

Plain `bun test` must never contact a live model, because `pcc` spends the owner's Apple ID quota. `bunfig.toml` preloads `test/support/no-live-models.ts`, which points `fm serve` at a socket that does not exist unless `FM_SERVER_EVAL` or `FM_SERVER_E2E_MODEL` is set. Put any new live test behind one of those, and cover the same behavior with a mock.

The context suite lives in `test/support/context-suite.ts` (fixtures, seeded filler, answer scoring, optional `knownGaps` for documented live misses). `test/unit/ContextSuite.test.ts` asserts deterministic fact retention and reachability; `test/unit/ContextSuiteApp.test.ts` captures mocked `respond` arguments to check the virtualize and `ccr` HTTP paths; `test/eval/ContextSuite.eval.test.ts` is the opt-in live scorecard, reporting `yes`/`no`/`known` per case and mode and flagging known gaps that start passing.

`test/support/pcc-stand-in/` serves `pcc` on a private socket from a provider named in the git-ignored `.stand-in/config.json`, or from recorded PCC replies; its `README.md` has setup and limits. Develop with `--fake`, which needs no key and costs nothing. Never commit, publish, or train a model on anything in `.stand-in/`, and do not use `--mode record` without the owner's go-ahead, because it sends prompts to real PCC. Stand-in scores are not PCC scores. `calibrate.ts` compares the two on 40 prompts frozen by `calibration-frozen.json` in two batches of 20 (batch-1: slots 1–20; batch-2: slots 21–40 with 8 repeats from batch-1) — the daily quota ledger follows Apple's reported reset when a quota report from the past 24 hours exists, otherwise midnight EST (20 per day, 40 total). Do not edit the prompts, grading, or report files once replies exist, and do not use `--send-to-pcc` without the owner's go-ahead.

The agent harness lives in `test/support/agent-eval/`: `fixtures.ts` (seeded logs, specs, JSON pages, diffs, pressure turns), `tools.ts` (`SandboxedToolkit`: allowlisted `bash`, path-guarded `read_file`/`write_file`, fixture `web_fetch`), `scenarios.ts` (live scenarios plus graders that run in a temp dir outside the workspace and assert on the produced code), `chat-client.ts` (buffered/SSE client that counts hidden hops), `runner.ts` (bounded client tool loop against `/v1/chat/completions`), and `replay.ts` (recorded transcripts with `requiredFacts`, `knownLostFacts`, `orderedFacts`, calibration ranges, baseline-overflow expectations, and `REPLAY_TARGETS`: `system` 4k, `system` 8k, `pcc` 32k, and `pcc` 32k with a four-turn cap). `request-budget.ts` picks the rows (`core` on `pcc`, most informative first; `full` on `system`), prints planned request counts plus the daily (Apple-reported reset when fresh, else midnight EST) ledger's remainder, and enforces the effective cap (min of `FM_SERVER_EVAL_MAX_REQUESTS` and the ledger remainder) at the fm-serve adapter, where it also records every raw reply. Every real `pcc` request in any eval run is written to `.stand-in/pcc-eval-ledger.txt` (100 per quota day — Apple's reported reset when fresh, else midnight EST — failures included, separate from the calibration ledger's 20/40); a run whose expected plan exceeds the remainder refuses before sending anything; real `pcc` sends are paced at random 5-30 second intervals — across agents, through the shared `.stand-in/pcc-pace.txt` marker — and a 429 rate limit is retried inside the adapter with an escalating backoff (15s → 30s → 60s → 90s, four retries, each a ledgered send; quota exhaustion is never backoff-retried, and streams retry only before any text was emitted). Past the approved 100/day budget the balancer keeps sending (marked stretch) with no hard ceiling — Apple's own quota report is captured from `fm serve` health before every real send; `limit_reached` stops it, and an observed refusal blocks every run on the machine until the reported `resets_at` (or the next quota reset — fresh Apple report, else midnight EST — if none). Every real send is appended to `.stand-in/pcc-usage.jsonl` with the quota report, quota-day count, and token usage, so `summarizeUsage` (and `bun run pcc:usage`) can passively bracket the real limit in requests and tokens per quota period, hour, and minute — the method and observations live in `afm-context-virtualization/docs/pcc-quota-experiment.md`; no runs are made just to learn it. Pacing and stretch key off the serve socket, so stand-in runs keep their own pace, budget semantics, and plan. A **remote real-PCC endpoint** (second Mac: `ssh -fN -L 127.0.0.1:1976:127.0.0.1:1976 homeserver` + `bun run pcc:bridge`, then `FM_SERVE_ANYWHERE_SERVE_SOCK=/tmp/fm-serve-remote.sock FM_SERVER_PCC_REMOTE=1 PCC_DEVICE=homeserver` — the flag marks the non-default socket as real PCC; calibration and eval honor it) gets the full real-PCC policy (pacing, backoff, usage log, quota probes). Entries carry `device`; an observed refusal blocks only its own device (or local when no label), since per-device quota pools are separate. `failure-record.ts` labels each virtualize failure (overflow, cut-off tool call, empty reply, wrong answer) from those records; `test/unit/RequestBudget.test.ts` pins the `pcc` counts, so update them when you change scenarios, steps, or hops. A case that virtualize cannot serve on a target needs a `knownGaps` entry; undocumented gaps and stale entries both fail the replay. `test/support/agent-eval/replay-child.ts` is a process-isolated worker — not a `.test` file, so `bun test` never picks it up; it stubs `fm-serve-anywhere` and captures the prepared prompt, so `bun test test/unit/AgentReplay.test.ts` measures payload retention deterministically. The worker must stay process-isolated because `mock.module` is process-wide. `test/support/agent-eval/diagnostics.ts` gates both live scorecards (model, window, quota stop) and explains skipped or failed live runs via `/v1/quota-usage` and the `fm serve` health quota fields. `test/eval/AgentLoop.eval.test.ts` is the opt-in live matrix (`none/off`, `compact/off`, `compact/lite`, `compact/filler`, `virtualize/ccr`) reporting grade, misses, termination, steps, invalid tool calls, overflow, tokens, latency, and per-turn estimated vs server tokens.

## Conventions

- **ESM only** — all imports use `.js` extensions (`"module": "NodeNext"`)
- **TypeScript** — strict mode, `src/` → `dist/` mirroring
- **Lint/format** — Biome (`pnpm run check`)
- **Errors** — SDK errors flow through `SdkErrorMapper` → `AfmError` → OpenAI JSON envelope; `fm serve` errors are classified by message text only, because `fm-serve-anywhere` drops the HTTP status, so test new cases with the exact text
- **Streaming on virtualize** — call the backend unstreamed; `fm-serve-anywhere` drops an `event: error` frame, which makes a cut-off reply look complete
- **Model IDs and routes** — `auto` is a pseudo-model for `system` plus `x_route: "auto"` and is the only way, with that field, to escalate; explicit `system` must never call or probe PCC; `system` and `pcc` use `fm-serve` by default; `system` may opt into the on-device SDK; virtualization currently supports both model IDs on `fm-serve`; others are rejected with 400
- Do not add CLI subcommands or general-purpose CLI features; this repository is focused on the server/API interface.

## SDK error → HTTP status

| SDK error | HTTP |
|-----------|------|
| `GuardrailViolationError` | 400 |
| `ExceededContextWindowSizeError` | 400 |
| `RateLimitedError` / `ConcurrentRequestsError` | 429 |
| `AssetsUnavailableError` | 503 |

## What NOT to do

- Do not reintroduce subprocess backends for on-device inference (`bridge/`, `afm-fm-helper`)
- Do not split back into a pnpm workspace monorepo without explicit direction
- Do not add `--helper` / `AFM_HELPER_PATH` flags

## Making changes

| Task | Where to edit |
|------|---------------|
| New HTTP route | `src/server/app.ts` |
| Quota usage | `src/server/quota/QuotaService.ts` |
| Automatic routing | `src/server/router/escalation.ts`, `src/server/context/map-reduce.ts` |
| OpenAI request schema | `src/server/openai/index.ts` |
| Validation rules | `src/server/validators/ChatRequestValidator.ts` |
| On-device inference | `src/server/sdk/InferenceService.ts` |
| fm-serve inference | `src/server/fm-serve/FmServeInferenceService.ts` |
| SDK error mapping | `src/server/sdk/SdkErrorMapper.ts` |
| MCP tool injection | `src/server/mcp/McpClient.ts`, `src/server/app.ts` |

After edits: `pnpm run build && bun test && pnpm run typecheck`.

## Release

See `RELEASING.md`. Release artifacts:

- `fm-server-prebuilt-arm64-apple-darwin-{version}.tar.gz`
- Homebrew formula `fm-server.rb` in `tariqwest/homebrew-tap`

Env vars: `GITHUB_TOKEN`, `RELEASE_DRY_RUN`, `TAP_DIR` (default `~/.cache/fm-server-tap`).

## Related docs

- `.agents/sdk-migration-plan.md` — historical migration notes (subprocess → in-process SDK)
- `RELEASING.md` — release workflow

<!-- graphicle:start (added by graphicle setup; graphicle disconnect removes it) -->
## Graphicle
Use the `graphicle` MCP server for where or how something works, for questions across files or history, and before changing unfamiliar code: `recall_project` or `query_graph` with the question, then `get_node` and `get_neighbors` for one symbol; answers cite file and lines. For an exact identifier you already know, grep is enough.
Without the server, run `graphicle context "<question>"` in a terminal.
<!-- graphicle:end -->
