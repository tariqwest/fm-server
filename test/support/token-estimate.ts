/**
 * Offline stand-in for the `system` tokenizer. Four characters per token is too
 * low for virtualized prompts: live counts averaged 1.47 times that, mostly
 * because a 64-character artifact id costs about 50 tokens. The weights are
 * fitted to the live counts recorded on 2026-12-30;
 * test/unit/RecordedReplies.test.ts checks them against a sample of those.
 */
export function estimateSystemTokens(text: string): number {
  const ids = text.match(/[a-f0-9]{64}/g)?.length ?? 0;
  const rest = text.replace(/[a-f0-9]{64}/g, " ");
  const count = (pattern: RegExp) => rest.match(pattern)?.length ?? 0;
  return Math.ceil(
    50.1 * ids +
      1.09 * count(/[A-Za-z]+/g) +
      1.43 * count(/[0-9]/g) +
      0.37 * count(/[^A-Za-z0-9\s]/g) +
      3.91 * count(/\n/g),
  );
}
