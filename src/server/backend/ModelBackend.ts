// ============================================================================
// ModelBackend.ts — On-device vs Private Cloud Compute routing.
// Pure, no FoundationModels dependency. The Swift helper does the actual
// dispatch; this type just records the user's choice and parses model-id
// strings into one of the two backends.
// ============================================================================

export type ModelBackend = "onDevice" | "privateCloudCompute";
export type ModelID = "system" | "pcc";

export interface ModelRoute {
  backend: ModelBackend;
  /** Underlying model ID to send to the selected backend (including PCC). */
  model: ModelID;
}

export const ModelBackend = {
  default: "privateCloudCompute" as ModelBackend,

  /** Normalize a supported model ID, or null when it is not accepted. */
  normalizeModelID(model: string | null | undefined): ModelID | null {
    const raw = model?.trim().toLowerCase();
    return raw === "system" || raw === "pcc" ? raw : null;
  },

  /** Select the implementation backend independently from the requested model ID. */
  resolve(model: string | null | undefined, useSdkForSystem = false): ModelBackend {
    return ModelBackend.resolveRoute(model, useSdkForSystem).backend;
  },

  /**
   * Resolve both the implementation backend and the underlying model ID.
   * PCC requests preserve the requested model ID (`system` vs `pcc`).
   */
  resolveRoute(model: string | null | undefined, useSdkForSystem = false): ModelRoute {
    const id = ModelBackend.normalizeModelID(model) ?? "pcc";
    const backend: ModelBackend =
      id === "system" && useSdkForSystem ? "onDevice" : "privateCloudCompute";
    return { backend, model: id };
  },

  canonicalModelID(b: ModelBackend): string {
    return b === "onDevice" ? "system" : "pcc";
  },

  displayLabel(b: ModelBackend): string {
    return b === "onDevice" ? "on-device" : "Private Cloud Compute";
  },

  /** Compatibility helper: model IDs are not backend selections. */
  fromModelName(name: string | null | undefined): ModelBackend {
    return ModelBackend.resolve(name);
  },
} as const;
