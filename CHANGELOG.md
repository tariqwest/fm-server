# Changelog

## Unreleased

- End a streamed reply that fills the context window with `finish_reason: "length"` and its partial text, including requests with tools or `virtualize`.
- Send `max_tokens`, `temperature`, `top_p`, and `seed` to `fm-serve` as real options. `max_tokens` is now enforced there.
- Report the token usage from `fm-serve`, with `fm count-tokens` as the fallback.
- Update `fm-serve-anywhere` from `0.2.0` to `0.2.1`.
