import { createHash } from "node:crypto";
import { countTokens as countFmServeTokens } from "fm-serve-anywhere";

export class CachedTokenizer {
  private readonly counts = new Map<string, number>();
  constructor(private readonly maxEntries = 30_000) {}

  async count(text: string, instructions?: string): Promise<number> {
    const key = createHash("sha256")
      .update(instructions ?? "")
      .update("\0")
      .update(text)
      .digest("hex");
    const cached = this.counts.get(key);
    if (cached !== undefined) {
      this.counts.delete(key);
      this.counts.set(key, cached);
      return cached;
    }
    const result = await countFmServeTokens(text, instructions ? { instructions } : undefined);
    this.counts.set(key, result.count);
    if (this.counts.size > this.maxEntries) {
      const oldestKey = this.counts.keys().next().value;
      if (oldestKey !== undefined) this.counts.delete(oldestKey);
    }
    return result.count;
  }
}
