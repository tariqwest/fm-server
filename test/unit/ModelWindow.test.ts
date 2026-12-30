import { describe, expect, test } from "bun:test";
import {
  PCC_CONTEXT_WINDOW,
  SYSTEM_CONTEXT_WINDOW_8K,
  SYSTEM_CONTEXT_WINDOW_FALLBACK,
  defaultOutputReserveForWindow,
  resolveModelWindow,
} from "../../src/server/context/config.js";

describe("resolveModelWindow", () => {
  test("lets a global contextWindow override win for every model", () => {
    expect(resolveModelWindow("system", "fmServe", { contextWindow: 2048 })).toBe(2048);
    expect(resolveModelWindow("pcc", "fmServe", { contextWindow: 2048 })).toBe(2048);
    expect(
      resolveModelWindow("system", "onDevice", {
        contextWindow: 2048,
        inference: { contextSize: 4096 },
      }),
    ).toBe(2048);
  });

  test("budgets pcc at 32768 unless overridden", () => {
    expect(resolveModelWindow("pcc", "fmServe", {})).toBe(PCC_CONTEXT_WINDOW);
  });

  test("uses the SDK size for on-device system", () => {
    expect(resolveModelWindow("system", "onDevice", { inference: { contextSize: 4096 } })).toBe(
      SYSTEM_CONTEXT_WINDOW_FALLBACK,
    );
    expect(resolveModelWindow("system", "onDevice", { inference: { contextSize: 8192 } })).toBe(
      SYSTEM_CONTEXT_WINDOW_8K,
    );
  });

  test("uses the native SDK size for fm-serve system and falls back to 4096", () => {
    expect(resolveModelWindow("system", "fmServe", { nativeContextSize: 4096 })).toBe(4096);
    expect(resolveModelWindow("system", "fmServe", { nativeContextSize: null })).toBe(
      SYSTEM_CONTEXT_WINDOW_FALLBACK,
    );
  });

  test("caps fm-serve system at 8192 and never budgets it as 32768", () => {
    expect(resolveModelWindow("system", "fmServe", { nativeContextSize: 8192 })).toBe(
      SYSTEM_CONTEXT_WINDOW_8K,
    );
    expect(resolveModelWindow("system", "fmServe", { nativeContextSize: 32768 })).toBe(
      SYSTEM_CONTEXT_WINDOW_8K,
    );
    expect(resolveModelWindow("system", "fmServe", { nativeContextSize: 32768 })).not.toBe(
      PCC_CONTEXT_WINDOW,
    );
  });

  test("scales the default eval output reserve to the live window", () => {
    expect(defaultOutputReserveForWindow(4096)).toBe(1100);
    expect(defaultOutputReserveForWindow(8192)).toBe(1700);
    expect(defaultOutputReserveForWindow(32768)).toBe(6000);
  });
});
