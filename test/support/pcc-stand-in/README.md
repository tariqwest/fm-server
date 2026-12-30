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
         "id": "homeserver-ext/auto/qwen3.8-27b",
         "inputPerMTok": null,
         "outputPerMTok": null,
         "extraBody": { "enable_thinking": false }
       },
       "second": null
     }
   }
   ```

2. Change what differs. Any OpenAI-compatible address works. Plain `http` is accepted
   for this Mac and its local network only.
   - `second` takes the same fields as `main` and is optional.
   - Prices are dollars per million tokens. With `null`, the plan and the results show
     request and token counts and "price unknown".
   - `extraBody` is where thinking is turned off, because PCC's replies through
     `fm serve` have none. The field depends on the provider: this gateway takes
     `enable_thinking: false` for Qwen and ignores `reasoning_effort` and
     `chat_template_kwargs`. OpenRouter takes `"reasoning": { "effort": "none" }`.
     The summary warns when a model was thinking anyway.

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
- `record` stops at 20 prompts in 24 hours and 40 in total, across all runs. It
  needs `fm serve` already running in Terminal and never starts it.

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
