import { describe, expect, it } from "vitest";

import { LlmProviderError } from "./provider.js";

describe("LlmProviderError", () => {
  it("has a kind, and a plain Error is not an LlmProviderError", () => {
    const error = new LlmProviderError("quota", "model tokens are exhausted");

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(LlmProviderError);
    expect(error.name).toBe("LlmProviderError");
    expect(error.kind).toBe("quota");
    expect(error.message).toBe("model tokens are exhausted");

    expect(new Error("plain failure") instanceof LlmProviderError).toBe(false);
  });
});
