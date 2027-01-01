import { describe, expect, it } from "bun:test";
import { ModelBackend } from "../../src/server/backend/ModelBackend.js";
import { ChatCompletionRequest } from "../../src/server/openai/index.js";
import { ChatRequestValidator } from "../../src/server/validators/ChatRequestValidator.js";

describe("ModelBackend routing policy", () => {
  it("defaults both supported model IDs to PCC", () => {
    expect(ModelBackend.resolve("system")).toBe("fmServe");
    expect(ModelBackend.resolve("pcc")).toBe("fmServe");
    expect(ModelBackend.default).toBe("fmServe");
  });

  it("uses the SDK only when explicitly enabled for system", () => {
    expect(ModelBackend.resolve("system", true)).toBe("onDevice");
    expect(ModelBackend.resolve("pcc", true)).toBe("fmServe");
  });

  it("preserves the requested underlying model for PCC routes", () => {
    expect(ModelBackend.resolveRoute("system")).toEqual({
      backend: "fmServe",
      model: "system",
    });
    expect(ModelBackend.resolveRoute("pcc")).toEqual({
      backend: "fmServe",
      model: "pcc",
    });
    expect(ModelBackend.resolveRoute("system", true)).toEqual({
      backend: "onDevice",
      model: "system",
    });
    expect(ModelBackend.resolveRoute("pcc", true)).toEqual({
      backend: "fmServe",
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
    expect(ChatRequestValidator.message({ kind: "invalidModel", model: "gpt-4" })).toContain(
      "does not exist",
    );
  });

  it("validates reasoning_effort values in the schema", () => {
    for (const value of ["low", "medium", "high"]) {
      expect(
        ChatCompletionRequest.safeParse({
          model: "pcc",
          reasoning_effort: value,
          messages: [{ role: "user", content: "hi" }],
        }).success,
      ).toBe(true);
    }
    expect(
      ChatCompletionRequest.safeParse({
        model: "pcc",
        reasoning_effort: "extreme",
        messages: [{ role: "user", content: "hi" }],
      }).success,
    ).toBe(false);
  });

  it("rejects an invalid reasoning_effort value in the validator too", () => {
    const failure = ChatRequestValidator.validate({
      model: "pcc",
      reasoning_effort: "extreme",
      messages: [{ role: "user", content: "hi" }],
    } as never);
    expect(failure).toEqual({
      kind: "invalidParameterValue",
      detail: "Parameter 'reasoning_effort' must be 'low', 'medium', or 'high'.",
    });
  });

  it("gates single-image input to fm-serve routes and rejects multiples/invalid cases", () => {
    const imageMessage = (urls: string[], role = "user") => ({
      role,
      content: [
        { type: "text" as const, text: "hi" },
        ...urls.map((url) => ({ type: "image_url" as const, image_url: { url } })),
      ],
    });
    expect(
      ChatRequestValidator.validate({
        model: "pcc",
        messages: [imageMessage(["data:image/png;base64,AA=="])],
      } as never),
    ).toBeNull();
    expect(
      ChatRequestValidator.validate(
        { model: "system", messages: [imageMessage(["data:image/png;base64,AA=="])] } as never,
        { useSdkForSystem: true },
      ),
    ).toEqual({ kind: "imageContent" });
    expect(
      ChatRequestValidator.validate({
        model: "system",
        messages: [imageMessage(["a", "b"])],
      } as never),
    ).toEqual({ kind: "invalidImage", failure: { kind: "multiple", count: 2 } });
    expect(
      ChatRequestValidator.validate({ model: "pcc", messages: [imageMessage(["  "])] } as never),
    ).toEqual({ kind: "invalidImage", failure: { kind: "emptyUrl" } });
  });
});
