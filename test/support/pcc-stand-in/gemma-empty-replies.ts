// ============================================================================
// gemma-empty-replies.ts — The exact raw replies behind the full sweep's
// 11 un-restorable empty answers (Gemma, 2026-12-30, run results under
// .stand-in/results/2026-12-30T23-29-21-758Z-STAND-IN-...gemma-4-31b-it...).
// Each `written` is the host's logprobs token text, verbatim from oddReply
// in that run's summary.json. Six distinct texts; the read_file one occurred
// six times. Tests restore from these without any gateway calls.
// ============================================================================

export interface RecordedEmptyReply {
  /** Where it was seen in the sweep (repeat, request number). */
  seen: string[];
  /** The reply as the model wrote it, from the host's token list. */
  written: string;
}

export const GEMMA_EMPTY_REPLIES: RecordedEmptyReply[] = [
  {
    written:
      '<|tool_call>call:tool_calls:{"tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "write_file", "arguments": "{\\"path\\": \\"src/api/payouts.ts\\", \\"content\\": \\"import { transfer } from \\\\\\"../core/transfer.js\\\\\\";\\\\n\\\\nexport function sendPayout(account: string, amount: number) {\\\\n  return transfer({ from: account, to: \\\\\\"treasury-main\\\\\\", amount });\\\\n}\\"}"}}]}<tool_call|><|tool_response>',
    seen: ["run 1 request 139"],
  },
  {
    written:
      '<|channel>thought\n<channel|><|tool_call>call:tool_calls:{"tool_calls": [{"id": "call_check_files", "type": "function", "function": {"name": "bash", "arguments": "{\\"command\\": \\"bun test\\"}"}}]}<tool_call|><|tool_response>',
    seen: ["run 1 request 145"],
  },
  {
    written:
      '<|channel>thought\n<channel|><|tool_call>call:tool_calls:{"tool_calls": [{"id": "call_fix_webhooks_import", "type": "function", "function": {"name": "write_file", "arguments": "{\\"path\\": \\"src/webhooks.ts\\", \\"content\\": \\"import { transfer } from.\\\\\\"./core/transfer.js\\\\\\";\\\\n\\\\nexport function handleRefundWebhook(payload: { account: string; amount: number }) {\\\\n  return transfer({ from: payload.account, to: \\\\\\"refund-clearing\\\\\\", amount: payload.amount, dryRun: true });\\\\n}\\"}"}]}<tool_call|><|tool_response>',
    seen: ["run 1 request 154"],
  },
  {
    written:
      '<|tool_call>call:tool(s):read_file({"path": "src/core/parser.ts"})<tool_call|><|tool_response>',
    seen: [
      "run 1 request 187",
      "run 1 request 193",
      "run 2 request 194",
      "run 2 request 196",
      "run 2 request 198",
      "run 3 request 200",
    ],
  },
  {
    written:
      '<|tool_call>call:tool_calls:{"tool_calls": [{"id": "call_page5", "type": "function", "function": {"name": "web_fetch", "arguments": "{\\"url\\": \\"https://api.internal/incidents?page=5\\"}"}}]}<tool_call|><|tool_response>',
    seen: ["run 2 request 112"],
  },
  {
    written:
      '<|tool_call>call:tool_calls":[{"id": "call_read_parser", "type": "function", "function": {"name": "read_file", "arguments": "{\\"path\\": \\"src/core/parser.ts\\"}"}}]<tool_call|><|tool_response>',
    seen: ["run 3 request 202"],
  },
];
