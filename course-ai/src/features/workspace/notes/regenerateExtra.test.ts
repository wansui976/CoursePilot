import { describe, expect, it } from "vitest";
import { NOTES_EXTRA_MAX, togglePreset } from "./regenerateExtra";

describe("togglePreset", () => {
  it("adds a preset on its own line and removes it when clicked again", () => {
    expect(togglePreset("", "更简洁一点")).toBe("更简洁一点");
    expect(togglePreset("只记结论\n", "更简洁一点")).toBe("只记结论\n更简洁一点");
    expect(togglePreset("只记结论\n  更简洁一点  \n\n", "更简洁一点")).toBe("只记结论");
  });

  it("never grows past the limit the backend keeps", () => {
    const long = "很".repeat(NOTES_EXTRA_MAX - 2);
    expect(togglePreset(long, "加一节易错点").length).toBe(NOTES_EXTRA_MAX);
  });
});
