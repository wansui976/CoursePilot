import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock, platform } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  platform: { android: true },
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@/lib/platform", () => ({
  isAndroid: () => platform.android,
  isIOS: () => false,
}));

import { setNativeVideoFullscreen, wantsLandscapeFullscreen } from "./nativeFullscreen";

const COMMAND = "plugin:mobile-files|set_video_fullscreen";

describe("Android video fullscreen bridge (#59)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    platform.android = true;
  });

  it("turns landscape videos sideways, leaves portrait, audio and unknown sizes alone", () => {
    expect(wantsLandscapeFullscreen(1920, 1080)).toBe(true);
    expect(wantsLandscapeFullscreen(1080, 1080)).toBe(true);
    expect(wantsLandscapeFullscreen(1080, 1920)).toBe(false);
    expect(wantsLandscapeFullscreen(0, 0)).toBe(false);
  });

  it("asks the native side on Android only", () => {
    setNativeVideoFullscreen(true, true);
    expect(invokeMock).toHaveBeenCalledWith(COMMAND, { active: true, landscape: true });

    invokeMock.mockClear();
    platform.android = false;
    setNativeVideoFullscreen(true, true);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("does not throw when the native call fails", async () => {
    invokeMock.mockRejectedValueOnce(new Error("no plugin"));
    expect(() => setNativeVideoFullscreen(false, false)).not.toThrow();
    await Promise.resolve();
  });

  describe("native wiring", () => {
    const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

    it("lists the command so the ACL lets the frontend call it", () => {
      expect(read("src-tauri/build.rs")).toContain('"set_video_fullscreen"');
    });

    it("rotates to landscape, hides the system bars and gives both back on exit", () => {
      const plugin = read(
        "src-tauri/gen/android/app/src/main/java/dev/courseai/mobilefiles/MobileFilesPlugin.kt",
      );
      expect(plugin).toContain("fun setVideoFullscreen(invoke: Invoke)");
      expect(plugin).toContain("SCREEN_ORIENTATION_SENSOR_LANDSCAPE");
      expect(plugin).toContain("SCREEN_ORIENTATION_UNSPECIFIED");
      expect(plugin).toContain("controller.hide(WindowInsetsCompat.Type.systemBars())");
      expect(plugin).toContain("controller.show(WindowInsetsCompat.Type.systemBars())");
    });
  });
});
