# Changelog

## Unreleased

- Keep the client's `response_format` on client-visible `fm-serve` replies while omitting it from virtualize/auto hidden hop follow-ups and map-reduce notes.
- Update `fm-serve-anywhere` to `2.2.0` and forward native structured-output `response_format`, single-image `image_url` input, and PCC-only `reasoning_effort` to the `fm-serve` backend. `fm-serve` routes omit `text` and normalize `json_schema`; the on-device SDK route keeps prompt-engineered JSON instructions.
- End a streamed reply that fills the context window with `finish_reason: "length"` and its partial text, including requests with tools or `virtualize`.
- Send `max_tokens`, `temperature`, `top_p`, and `seed` to `fm-serve` as real options. `max_tokens` is now enforced there.
- Report the token usage from `fm-serve`, with `fm count-tokens` as the fallback.
- Update `fm-serve-anywhere` to `2.1.0` (GitHub release tarball), which forwards the generation options and usage, surfaces the real overflow error frame, and fixes `countTokens` for dash-leading prompts, dash-leading instructions, and blank prompts.
