# Historical assessment: P2 product overlap with afm

> Historical planning note from 2026-08-08. CLI references describe a former product surface and are not current fm-server functionality. The current product is an API-only server with a minimal Homebrew service launcher.

**Date:** 2026-08-08  
**Source:** P2 from `javascript-apple-fm-sdk/.agents/plans/upstream-integration-analysis-2026-08.md`, evaluated in **fm-server**.

## Problem

P2 in the upstream SDK plan is product overlap with `afm` without forking Swift (interop docs, optional OpenAI serve, schema/tool dry-run, point UI at afm, monitor adapters/PCC). Assess what that means for fm-server and what remains to do here vs in the SDK.

## State at time of assessment

At the time of this assessment, fm-server was the JS-native OpenAI-compatible surface over Apple Foundation Models:

- `system` via javascript-apple-fm-sdk (in-process)
- `pcc` via fm-serve-anywhere (`fm` CLI / `fm serve`)
- Hono `/v1/*`, streaming, auth, MCP tool injection, and Homebrew service packaging
- Former CLI commands (`serve`, `respond`, `chat`, and schema generation) have since been removed.

## P2 checklist vs fm-server

### 8 — Interop doc: in-process SDK vs afm serve

**Historical status:** Addressed in README (2026-08-08)

Added **When to use what** covering SDK, fm-server, fm-serve-anywhere, and afm (`afm serve` / `afm serve --ui`).

### 9 — Optional OpenAI-compatible mini-server / thin package

**Historical status:** Done (exceeded)

This package *is* that product (`startServer` / `createApp`, Homebrew). Not a future SDK example.

**Implication for upstream SDK plan:** item 9 should **document/depend on fm-server**, not implement a second serve layer inside the SDK repo.

### 10 — Schema/tool dry-run validate (afm tool validate / schema run)

**Historical status:** Partial / deferred

- Runtime support at the time included tools + `response_format` (`json_object` / `json_schema`) and chat request validation.
- The former CLI schema-generation and validation commands are not part of the current API-only product.
- CLI work was deferred at the time; the former CLI surface has since been removed.

### 11 — Point UI users at afm serve --ui; do not rebuild workbench

**Historical status:** Addressed in README

No workbench in-tree (correct). README points advanced UI users at afm.

### 12 — Monitor adapters/PCC; only via C FFI when available

**Historical status:** Partially superseded / correct split

- On-device adapters: still wait on `foundation-models-c` (SDK concern)
- **PCC already productized** in fm-server via fm-serve-anywhere — not N-API, intentional package split
- Do not block fm-server PCC on C FFI; do not reimplement afm bridge / Foundation Lab signing in Node

## Historical recommended positioning (stack)

| Need | Use |
|------|-----|
| In-process Node/TS sessions, tools, guided gen | javascript-apple-fm-sdk / javascript-apple-fm-sdk |
| OpenAI HTTP, Homebrew, MCP, system + pcc | **fm-server** |
| PCC-only lib / Terminal-hosted fm serve | **fm-serve-anywhere** |
| Swift CLI, adapters, browser workbench | **afm** |

## Adjacent gaps (not P2, nearby)

- Image content rejected server-side while SDK plan has multimodal attachments — product lag if parity desired
- Dep path still `../javascript-apple-fm-sdk` vs analysis under `javascript-apple-fm-sdk` — naming/path hygiene
- Zod remains v3 here; Zod 4 is P3 on the SDK plan

## Historical explicit non-goals (fm-server)

- Workbench UI
- Reimplementing afm bridge / Foundation Lab signing
- Second OpenAI server inside the SDK repo
- Waiting on C FFI before shipping PCC via fm-serve-anywhere

## Bottom line

In the historical assessment, P2 was considered largely shipped (item 9). The current package remains focused on the OpenAI-compatible HTTP API; CLI schema/tool helpers are outside its scope. For **javascript-apple-fm-sdk**, rewrite P2 item 9 to point at fm-server.

## Follow-ups (optional backlog)

1. Historical idea: schema/tool validation helpers (not part of the current product scope)
2. Historical follow-up: upstream SDK plan edit to reference fm-server as its canonical HTTP API
3. Image content / multimodal parity decision vs SDK
4. Package path/name alignment with javascript-apple-fm-sdk when ready
