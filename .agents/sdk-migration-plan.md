# Historical SDK Migration Plan: apple-fm-sdk

> Historical record: the plan below describes an earlier architecture and is retained for context. It is not current implementation guidance. The current product is an API-only server; both `system` and `pcc` use PCC by default, while `system` can opt into the in-process SDK.

## Historical Goal

The original goal was to remove subprocess backends (`/usr/bin/fm`, `afm-fm-helper`) and integrate the on-device SDK in-process inside `src/server/`, while keeping the OpenAI-compatible HTTP surface unchanged.

**Status: historical.** CLI-specific milestones and backend decisions below describe an earlier version and are not current product guidance. The former CLI surface has been removed.

## Historical Scope Decisions

1. **Drop PCC** until `apple-fm-sdk` adds `PrivateCloudComputeLanguageModel`. Reject `model: "pcc"` with 400.
2. **Drop subprocess/session fakery** — use real `LanguageModelSession` objects.
3. **Keep HTTP/MCP layer** — validators, MCP injection, tool resolution stay.

## Historical Architecture

```
Embedding application → Hono server → InferenceService → apple-fm-sdk (in-process FFI)
```

## Modules Added During Migration (`src/server/sdk/`)

| Module | Responsibility |
|--------|----------------|
| `ModelProvider.ts` | `SystemLanguageModel`, availability, context size, token counting |
| `GenerationMapper.ts` | OpenAI params → `GenerationOptions` |
| `SdkErrorMapper.ts` | SDK errors → `AfmError` |
| `InferenceService.ts` | Session lifecycle, respond, stream, shutdown |

## Historical PR Stack (completed)

1. Add `apple-fm-sdk` runtime dep + SDK adapter layer
2. Rewrite `Session.ts`, `app.ts`, `server.ts`
3. Rewrite former CLI commands; delete `backend.ts`
4. Delete `bridge/`, `fm/`, `helper/`
5. Update tests, docs, release pipeline
6. Consolidate monorepo → single package (historically included `src/server/` and `src/cli/`; the CLI was later removed)

## Historical Breaking Changes

- No `model: "pcc"`
- No `--helper` / `AFM_HELPER_PATH`
- No `/usr/bin/fm` or `afm-fm-helper` binary
- `quota-usage` removed (fm-only endpoint)

## Historical Session Strategy

Per-request session: create `LanguageModelSession` with instructions from `ContextManager`, respond, `release()` in `finally`. Multi-turn via existing text folding (Transcript upgrade deferred).

## Historical Streaming Notes

`streamResponse` yields cumulative snapshots; adapter converts to deltas via `snapshot.slice(prev.length)`.

## Historical Error Mapping

| SDK error | HTTP |
|-----------|------|
| `GuardrailViolationError` | 400 |
| `ExceededContextWindowSizeError` | 400 |
| `RateLimitedError` / `ConcurrentRequestsError` | 429 |
| `AssetsUnavailableError` | 503 |