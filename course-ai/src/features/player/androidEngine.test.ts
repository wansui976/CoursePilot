import { expect, it } from "vitest";
import { preferNative } from "./androidEngine";

const local = { source_type: "local", source_uri: null, bilibili_cid: null, file_path: "lesson.mp4" } as const;
it("keeps Bilibili in the WebView even after download unless forced", () => {
  for (const source of [
    { ...local, source_type: "bilibili" as const },
    { ...local, source_uri: "https://b23.tv/abc" },
    { ...local, bilibili_cid: "123" },
    { ...local, file_path: "/cache/BV1xx411c7mD.mp4" },
  ]) {
    expect(preferNative("auto", source)).toBe(false);
    expect(preferNative("force", source)).toBe(true);
  }
  expect(preferNative("auto", local)).toBe(true);
  expect(preferNative("web", local)).toBe(false);
  expect(preferNative("auto")).toBe(false);
});
