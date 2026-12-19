import { expect, it } from "vitest";
import { nextExam } from "./useAndroidLauncher";

it("counts exam calendar days in local time even across DST", () => {
  const plans = [{ date: "2026-03-08", name: "A" }, { date: "2026-03-10", name: "B" }];
  expect(nextExam(plans, new Date(2026, 2, 7, 23))).toBe("还有 1 天 · A");
  expect(nextExam(plans, new Date(2026, 2, 8, 17))).toBe("今天 · A");
  expect(nextExam(plans, new Date(2026, 2, 9))).toBe("还有 1 天 · B");
  expect(nextExam(plans, new Date(2026, 2, 11))).toBe("");
});
