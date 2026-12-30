// ============================================================================
// ModelBackend.ts — On-device SDK vs fm-serve backend routing.
// Pure, no FoundationModels dependency. The Swift helper does the actual
// dispatch; this type just records the user's choice and parses model-id
// strings into one of the two backends.
// ============================================================================

export type ModelBackend = "onDevice" | "fmServe";
export type ModelID = "system" | "pcc";

/**
 * Pseudo-model: `system` with PCC escalation turned on. It is accepted from
 * clients but never sent to a backend.
 */
export const AUTO_MODEL_ID = "auto";

export interface ModelRoute {
  backend: ModelBackend;
  /** Underlying model ID to send to the selected backend (`system` or `pcc`). */
  model: ModelID;
}

export const ModelBackend = {
  default: "fmServe" as ModelBackend,

  /** Normalize a supported model ID, or null when it is not accepted. */
  normalizeModelID(model: string | null | undefined): ModelID | null {
    const raw = model?.trim().toLowerCase();
    return raw === "system" || raw === "pcc" ? raw : null;
  },

  isAuto(model: string | null | undefined): boolean {
    return model?.trim().toLowerCase() === AUTO_MODEL_ID;
  },

  /** Select the implementation backend independently from the requested model ID. */
  resolve(model: string | null | undefined, useSdkForSystem = false): ModelBackend {
    return ModelBackend.resolveRoute(model, useSdkForSystem).backend;
  },

  /**
   * Resolve both the implementation backend and the underlying model ID.
   * fm-serve requests preserve the requested model ID (`system` vs `pcc`).
   * `auto` starts on `system` and always uses fm-serve, which virtualize needs.
   */
  resolveRoute(model: string | null | undefined, useSdkForSystem = false): ModelRoute {
    if (ModelBackend.isAuto(model)) return { backend: "fmServe", model: "system" };
    const id = ModelBackend.normalizeModelID(model) ?? "pcc";
    const backend: ModelBackend =
      id === "system" && useSdkForSystem ? "onDevice" : "fmServe";
    return { backend, model: id };
  },

  canonicalModelID(b: ModelBackend): string {
    return b === "onDevice" ? "system" : "pcc";
  },

  displayLabel(b: ModelBackend): string {
    return b === "onDevice" ? "on-device" : "fm-serve";
  },

  /** Compatibility helper: model IDs are not backend selections. */
  fromModelName(name: string | null | undefined): ModelBackend {
    return ModelBackend.resolve(name);
  },
} as const;
