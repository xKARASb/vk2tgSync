import { describe, expect, it } from "vitest";

describe("scaffold", () => {
  it("loads the entry module", async () => {
    const entry = await import("./index.js");
    expect(entry).toBeTypeOf("object");
  });
});
