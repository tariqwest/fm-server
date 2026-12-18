// ============================================================================
// ModelBackend.ts — On-device vs Private Cloud Compute routing.
// Pure, no FoundationModels dependency. The Swift helper does the actual
// dispatch; this type just records the user's choice and parses model-id
// strings into one of the two backends.
// ============================================================================

export type ModelBackend = "onDevice" | "privateCloudCompute";

export const ModelBackend = {
  default: "privateCloudCompute" as ModelBackend,

  /** Select the implementation backend independently from the requested model ID. */
  resolve(model: string | null | undefined, useSdkForSystem = false): ModelBackend {
    const raw = model?.trim().toLowerCase() ?? "";
    return raw === "system" && useSdkForSystem ? "onDevice" : "privateCloudCompute";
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
