import { describe, it, expect } from "bun:test";
import { ChatRequestValidator } from "../../src/server/validators/ChatRequestValidator.js";
import { ModelBackend } from "../../src/server/backend/ModelBackend.js";

describe("ModelBackend routing policy", () => {
  it("defaults both supported model IDs to PCC", () => {
    expect(ModelBackend.resolve("system")).toBe("privateCloudCompute");
    expect(ModelBackend.resolve("pcc")).toBe("privateCloudCompute");
    expect(ModelBackend.default).toBe("privateCloudCompute");
  });

  it("uses the SDK only when explicitly enabled for system", () => {
    expect(ModelBackend.resolve("system", true)).toBe("onDevice");
    expect(ModelBackend.resolve("pcc", true)).toBe("privateCloudCompute");
  });

  it("preserves the requested underlying model for PCC routes", () => {
    expect(ModelBackend.resolveRoute("system")).toEqual({
      backend: "privateCloudCompute",
      model: "system",
    });
    expect(ModelBackend.resolveRoute("pcc")).toEqual({
      backend: "privateCloudCompute",
      model: "pcc",
    });
    expect(ModelBackend.resolveRoute("system", true)).toEqual({
      backend: "onDevice",
      model: "system",
    });
    expect(ModelBackend.resolveRoute("pcc", true)).toEqual({
      backend: "privateCloudCompute",
      model: "pcc",
    });
  });
});

describe("ChatRequestValidator", () => {
  it("accepts pcc model", () => {
    const failure = ChatRequestValidator.validate({
      model: "pcc",
      messages: [{ role: "user", content: "hi" }],
    } as never);

    expect(failure).toBeNull();
  });

  it("accepts system model", () => {
    const failure = ChatRequestValidator.validate({
      model: "system",
      messages: [{ role: "user", content: "hi" }],
    } as never);

    expect(failure).toBeNull();
  });

  it("rejects unknown model IDs", () => {
    const failure = ChatRequestValidator.validate({
      model: "gpt-4",
      messages: [{ role: "user", content: "hi" }],
    } as never);

    expect(failure).toEqual({ kind: "invalidModel", model: "gpt-4" });
    expect(ChatRequestValidator.message(failure!)).toContain("does not exist");
  });
});
