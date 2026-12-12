import { describe, expect, it } from "vitest";
import { diffModels, modelsProblem, describeDiff } from "../providerModels.js";

describe("provider model list helpers", () => {
  it("reports what saving would add and remove", () => {
    expect(diffModels(["a", "b"], ["b", "c", "d"])).toEqual({ added: ["c", "d"], removed: ["a"] });
    expect(diffModels(["a"], ["a"])).toEqual({ added: [], removed: [] });
  });

  it("describes the change, or nothing when there is none", () => {
    expect(describeDiff({ added: ["c", "d"], removed: ["a"] })).toBe("+2 added, −1 removed");
    expect(describeDiff({ added: [], removed: ["a"] })).toBe("−1 removed");
    expect(describeDiff({ added: [], removed: [] })).toBeNull();
  });

  it("refuses an empty list but accepts any number of models", () => {
    expect(modelsProblem([])).toMatch(/at least one model/i);
    expect(modelsProblem(Array.from({ length: 1000 }, (_, i) => `m${i}`))).toBeNull();
    expect(modelsProblem(["a"])).toBeNull();
  });
});
