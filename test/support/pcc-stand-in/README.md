# PCC stand-in

Runs the `pcc` scorecards without using Private Cloud Compute. It takes the place
of `fm serve` on a private socket, so fm-server itself runs unchanged. It is for
testing only and is not in the published package.

A stand-in result says how fm-server behaves with a model of similar strength. It
does not say how PCC scores. Every output line starts with `[STAND-IN ...]`, and
says `uncalibrated` until the models have been compared with PCC on the same prompts.

| Mode | Who answers `pcc` | Cost |
|------|-------------------|------|
| `live` (default) | the substitute model from your config | provider charges |
| `replay` | saved PCC replies; a new prompt fails | none |
| `record` | **real PCC**, and its replies are saved | the Apple ID's daily allowance |

Try it with no key and no cost. The replies are fixed text, so the scores mean nothing:

```bash
bun run eval:stand-in --fake
```

## Setup

Run these from your own Terminal, in the repository.

1. Create the config. It goes in `.stand-in/` in the main checkout, which git ignores.

   ```bash
   bun run eval:stand-in --init
   ```

   It starts out like this, for a gateway on this Mac that needs no key:

   ```json
   {
     "baseUrl": "http://127.0.0.1:3425/v1",
     "apiKeyEnv": null,
     "models": {
       "main": {
         "id": "homeserver-ext/cheaperinf/qwen3.8-27b",
         "inputPerMTok": 0.13,
         "outputPerMTok": 0.78,
         "extraBody": {
           "reasoning": { "effort": "none" },
           "provider": { "quantizations": ["fp16", "bf16", "fp8"] }
         }
       },
       "second": {
         "id": "homeserver-ext/cheaperinf/gemma-4-31b-it",
         "inputPerMTok": 0.065,
         "outputPerMTok": 0.11,
         "extraBody": {
           "logprobs": true,
           "provider": { "quantizations": ["fp16", "bf16", "fp8"] }
         }
       }
     }
   }
   ```

2. Change what differs. Any OpenAI-compatible address works. Plain `http` is accepted
   for this Mac and its local network only.
   - `second` takes the same fields as `main` and is optional.
   - Prices are dollars per million tokens. CheaperInference changes its rates, so the
     summary adds up the cost each reply reports instead. With `null` prices, the plan
     shows request and token counts and "price unknown".
   - `extraBody` holds extra request fields. Use it to turn thinking off, because PCC's
     replies through `fm serve` have none. The field depends on the provider. Gemma
     has no field set, and did not think in its test runs. The summary warns when a
     model was thinking anyway.
   - `logprobs` is for Gemma. It often writes a tool call in its own format, which the
     host removes, so the reply arrives empty. The token list still has the call, and
     the stand-in rewrites it as the JSON fm-server asked for. The summary counts
     these, because fm-server itself cannot read that format. Other replies without
     text are flagged and kept in `oddReply` in `summary.json`. Qwen had one such reply
     in 79, with no token list either, cause not known.
   - `quantizations` keeps both models off 4-bit builds, going by what each host
     reports. A request fails if no host matches.
   - Both models name one route on purpose. The gateway's routing group for Gemma can
     reach a Google route that writes its thinking into the answer.

3. See the plan and the request cap. This sends nothing:

   ```bash
   bun run eval:stand-in
   ```

4. Add `--yes` to run it. Start with the default `core` set, then `--set full`, and
   `--model second` for the other model.

### If the provider needs a key

Set `apiKeyEnv` to `"PCC_STAND_IN_API_KEY"` in the config. Never put the key itself in
that file, or in a `.env` file, which Bun loads into every script here.

Save the key in the macOS keychain once. The command asks for it, so it stays out of
your shell history:

```bash
security add-generic-password -U -a "$USER" -s fm-server-pcc-stand-in -w
```

Then start runs like this. The runner removes the key from the environment of the
command it starts:

```bash
PCC_STAND_IN_API_KEY="$(security find-generic-password -a "$USER" -s fm-server-pcc-stand-in -w)" \
  bun run eval:stand-in
```

## Reading results

**One run is not enough to judge a change.** A gateway can send the same model ID to
different hosts, which may run it differently, so scores can move when fm-server did
not. Use `--repeat 3` before and after a change. It prints each row's score per run and
the range. Treat a difference inside that range as noise.

Every reply's model, `system_fingerprint`, provider, and gateway headers are saved in
`summary.json`. The summary prints `HOST CHANGED` when they differ within a run, and
`HOST UNKNOWN` when the gateway names only itself.

## Calibration

This checks how closely a stand-in matches real PCC. It sends 40 fixed prompts to PCC
in two batches of 20 (**batch-1** = slots 1–20; **batch-2** = slots 21–40, including
8 repeats from batch-1), and 31 of them to a stand-in five times each, then compares the
scores. **Daily quota ledger**: 20 prompts per quota day (Apple's reported `resets_at`
when the usage log has a report from the past 24 hours, otherwise midnight EST), 40 in
total, so the next batch can run as soon as the ledger allows. Status 2026-12-31:
batch-1 complete (20/20 replies); batch-2 8/20 (slots 21–28 replied; slots 29–40
remain).

1. See what each part would send. Neither command sends anything:

   ```bash
   bun run calibrate:stand-in --target pcc
   bun run calibrate:stand-in --target stand-in
   ```

2. Send batch-1 to **real PCC**, with `fm serve` running in Terminal. Run the same
   command again after the next quota reset (Apple's reported `resets_at` when fresh,
   otherwise midnight EST) for batch-2:

   ```bash
   bun run calibrate:stand-in --target pcc --send-to-pcc
   ```

3. Send the same prompts to a stand-in. Add `--model second` for the other model:

   ```bash
   bun run calibrate:stand-in --target stand-in --yes
   ```

4. Compare them. This only reads saved replies:

   ```bash
   bun run calibrate:stand-in
   ```

What protects the PCC allowance:

- Each of the 40 prompts is sent at most once and never retried. A failed prompt still
  counts as used.
- At most 20 go out per quota day (Apple's reported reset when fresh, else
  midnight EST), counted together with `--mode record`.
- The quota is checked before every prompt. Sending stops when it is nearly used up or
  `fm serve` doesn't report it.
- Ctrl-C waits for the current reply. Running a command again goes on where it stopped.

The prompts, their order, the grading, and the pass criteria are fixed by hashes in
`calibration-frozen.json`, so nobody can adjust them after seeing PCC's replies. If
any of them changes, the script refuses to send. `--freeze` stores new hashes and only
works while no reply has been saved.

A pass needs the stand-in to be within 4 of PCC's score on 28 scored prompts, within 2
on the 12 tool-call prompts, and within 2 on the 8 long-context ones. The rest of the
criteria are in `calibration-grading.ts`. It is a coarse check: it can catch a clearly
wrong stand-in but cannot prove that two models are equal.

Replies are saved in `.stand-in/calibration/`. PCC's also go to the recordings, so they
can be replayed. Try the whole thing with `--fake`, which uses a pretend PCC and
provider and keeps its files in `.stand-in/fake/`.

## Limits

- `--max-requests` defaults to the plan's worst case, for all repeats together.
  Provider retries count too.
- `--max-cost` defaults to $5 and needs prices in the config. Without them, only the
  request cap limits a run. Before each request the runner sets aside the price of
  the longest reply it allows, and stops when that could pass the limit.
- Prices come from your config. If they are wrong, so is the limit, unless the
  provider reports the cost itself. Set a limit in the provider account as well.
- A prompt with a path in your home folder, or anything that looks like a key, is
  not sent.
- `record` stops at 20 prompts per quota day (Apple's reported reset when fresh,
  else midnight EST) and 40 in total, across all runs. It needs `fm serve` already
  running in Terminal and never starts it.
- Live `pcc` eval runs (`eval:pcc`) draw on a separate daily ledger,
  `.stand-in/pcc-eval-ledger.txt`: 100 requests per quota day (same reset rule)
  across all eval runs, failed and refused requests included. The two ledgers
  never mix.
  `record` also stops at whatever that eval ledger has left, so the combined
  real-PCC spend of eval and record runs stays within 100 a day while the
  calibration budget keeps its own 20/40 numbers.

## What it copies from PCC

- The 32,768-token window and the error for passing it.
- Spent quota, with `--quota <n>`. Off by default.
- Speed, with `--pace`: about 9 seconds for an 18,000-token prompt and 12 for 26,000,
  plus the reply. This is an estimate, not a measurement.

It does not refuse prompts the way PCC does. A test can script that with the `refuse`
option of `startPccStandIn`, which uses `fm serve`'s wording.

## Recordings

Replies are saved per exact prompt under `.stand-in/recordings/`. Any change to the
prompt, such as a new system prompt, needs a new recording. They are for testing
fm-server only: do not commit or publish them, and never train or tune a model on them.

Scorecards and a `summary.json` for each run are in `.stand-in/results/`.

## Pacing, backoff, and the stretching heuristic (2026-12-31)

Real-PCC sends from any runner (eval scorecards, overflow reruns, calibration)
are paced at random intervals between 5 and 30 seconds through the shared
`.stand-in/pcc-pace.txt` marker, and a transient 429 is retried with an
escalating backoff of 15s, 30s, 60s, 90s (four retries). Quota exhaustion is
never backoff-retried.

The approved budget stays 100 requests per quota day (Apple's reported reset when
fresh, else midnight EST). Past 100 the balancer keeps sending — each send marked
stretch — with
**no hard ceiling**: `fm serve`'s quota report is captured before every real
send, and `limit_reached` stops it. An observed refusal blocks every run on
this machine until the reported `resets_at` (or the next quota reset — fresh
Apple report, else midnight EST — if none was reported).

Every real send is appended to `.stand-in/pcc-usage.jsonl`: source, quota-day
ledger count, stretch flag, prompt/completion tokens, outcome, and Apple's
quota report around the send. `summarizeUsage()` / `describeUsage()` (also
`bun run pcc:usage`) derive the passive-experiment view: usage in the quota
period (anchored on `resets_at`), trailing hour and minute, proven reach
(highest period usage that still got a reply) and observed ceiling (lowest
period usage at which Apple refused) — so the real limit can be bracketed in
requests and tokens from normal work, never from extra probes. Method,
history and tracker: `afm-context-virtualization/docs/pcc-quota-experiment.md`.

## Remote PCC from a second Mac (SSH port forward + bridge)

`fm-serve-anywhere` speaks Unix sockets only; a second Mac can expose `fm serve`
over HTTP (e.g. `fm serve --port 1976`), reached through an SSH local forward:

```
ssh -fN -L 127.0.0.1:1976:127.0.0.1:1976 homeserver          # tunnel
bun run pcc:bridge                                           # unix:/tmp/fm-serve-remote.sock -> http://127.0.0.1:1976
FM_SERVE_ANYWHERE_SERVE_SOCK=/tmp/fm-serve-remote.sock \
FM_SERVE_ANYWHERE_AUTO_SERVE=0 FM_SERVER_PCC_REMOTE=1 PCC_DEVICE=homeserver \
  bun run eval:pcc   |   bun run calibrate:stand-in --target pcc --send-to-pcc
```

- `FM_SERVER_PCC_REMOTE=1` marks the non-default socket as real PCC (without it
  any non-default socket is a stand-in/test double): pacing, backoff, stretch,
  quota probes and the usage log all apply.
- `PCC_DEVICE` labels the usage-log entries and scopes the refusal block to
  that device's pool (an unlabelled refusal blocks only the local device).
- The bridge listens on `FM_SERVE_ANYWHERE_REMOTE_SOCK` (default
  `/tmp/fm-serve-remote.sock`) and forwards to `FM_SERVE_ANYWHERE_REMOTE_URL`
  (default `http://127.0.0.1:1976`); request bodies are buffered and responses
  streamed through (SSE included).
- Offload plan and allocation: `afm-context-virtualization/docs/pcc-second-mac-offload-plan.md`.
