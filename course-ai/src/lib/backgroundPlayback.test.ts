import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock, addPluginListenerMock, platform } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  addPluginListenerMock: vi.fn(),
  platform: { android: true, ios: false },
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  addPluginListener: addPluginListenerMock,
}));
vi.mock("@/lib/platform", () => ({
  isAndroid: () => platform.android,
  isIOS: () => platform.ios,
}));

import {
  backgroundPlaybackSupported,
  loadBackgroundPlayback,
  persistBackgroundPlayback,
  releasePlayback,
  reportPlayback,
  resetBackgroundPlaybackForTests,
} from "./backgroundPlayback";

const COMMAND = "plugin:mobile-files|set_background_playback";

function control() {
  return { play: vi.fn(), pause: vi.fn() };
}

function sent() {
  return invokeMock.mock.calls.filter(([command]) => command === COMMAND).map(([, payload]) => payload);
}

describe("background playback bridge", () => {
  beforeEach(() => {
    localStorage.clear();
    resetBackgroundPlaybackForTests();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    addPluginListenerMock.mockReset();
    addPluginListenerMock.mockResolvedValue({ unregister: vi.fn() });
    platform.android = true;
    platform.ios = false;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("enables playback only for the current listening session", () => {
    const id = Symbol("audio");
    reportPlayback(id, { title: "A", playing: true, listen: true }, control());
    expect(sent().at(-1)).toEqual({ active: true, playing: true, title: "A" });
    expect(loadBackgroundPlayback()).toBe(false);
    reportPlayback(id, { title: "A", playing: true, listen: false }, control());
    expect(sent().at(-1)).toEqual({ active: false, playing: false, title: "" });
  });

  it("is off by default and only offered on phones", () => {
    expect(loadBackgroundPlayback()).toBe(false);
    expect(backgroundPlaybackSupported()).toBe(true);
    platform.android = false;
    expect(backgroundPlaybackSupported()).toBe(false);
    platform.ios = true;
    expect(backgroundPlaybackSupported()).toBe(true);
  });

  it("tells the native side nothing is playing while the setting is off", () => {
    reportPlayback(Symbol("a"), { title: "第 1 讲", playing: true }, control());
    expect(sent()).toEqual([{ active: false, playing: false, title: "" }]);
    expect(addPluginListenerMock).not.toHaveBeenCalled();
  });

  it("reports title and play state once enabled, without repeating itself", () => {
    persistBackgroundPlayback(true);
    const id = Symbol("a");
    reportPlayback(id, { title: "第 1 讲", playing: true }, control());
    reportPlayback(id, { title: "第 1 讲", playing: true }, control());
    reportPlayback(id, { title: "第 1 讲", playing: false }, control());
    expect(sent()).toEqual([
      { active: false, playing: false, title: "" },
      { active: true, playing: true, title: "第 1 讲" },
      { active: true, playing: false, title: "第 1 讲" },
    ]);
    expect(addPluginListenerMock).toHaveBeenCalledTimes(1);
    expect(addPluginListenerMock).toHaveBeenCalledWith("mobile-files", "backgroundPlayback", expect.any(Function));
  });

  it("stops when the setting is switched off", () => {
    persistBackgroundPlayback(true);
    reportPlayback(Symbol("a"), { title: "第 1 讲", playing: true }, control());
    persistBackgroundPlayback(false);
    expect(sent().slice(-1)[0]).toEqual({ active: false, playing: false, title: "" });
  });

  it("hands over from the video page to the mini player without stopping in between", () => {
    persistBackgroundPlayback(true);
    const page = Symbol("page");
    const mini = Symbol("mini");
    reportPlayback(page, { title: "第 1 讲", playing: true }, control());
    invokeMock.mockClear();
    releasePlayback(page);
    reportPlayback(mini, { title: "第 1 讲（小窗）", playing: true }, control());
    vi.advanceTimersByTime(1000);
    expect(sent()).toEqual([{ active: true, playing: true, title: "第 1 讲（小窗）" }]);
  });

  it("reports nothing playing a moment after the last player goes away", () => {
    persistBackgroundPlayback(true);
    const page = Symbol("page");
    reportPlayback(page, { title: "第 1 讲", playing: true }, control());
    invokeMock.mockClear();
    releasePlayback(page);
    expect(sent()).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(sent()).toEqual([{ active: false, playing: false, title: "" }]);
  });

  it("does not let a paused player take over from the one that is playing", () => {
    persistBackgroundPlayback(true);
    const playing = control();
    const paused = control();
    reportPlayback(Symbol("playing"), { title: "在放的", playing: true }, playing);
    reportPlayback(Symbol("paused"), { title: "暂停的", playing: false }, paused);
    expect(sent().slice(-1)[0]).toEqual({ active: true, playing: true, title: "在放的" });
  });

  it("routes notification buttons to the player that is reporting", async () => {
    persistBackgroundPlayback(true);
    const player = control();
    reportPlayback(Symbol("a"), { title: "第 1 讲", playing: true }, player);
    const handler = addPluginListenerMock.mock.calls[0][2] as (event: { action?: string }) => void;
    handler({ action: "pause" });
    expect(player.pause).toHaveBeenCalledTimes(1);
    handler({ action: "play" });
    expect(player.play).toHaveBeenCalledTimes(1);
  });

  it("does not call the Android plugin elsewhere", () => {
    platform.android = false;
    platform.ios = true;
    persistBackgroundPlayback(true);
    reportPlayback(Symbol("a"), { title: "第 1 讲", playing: true }, control());
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("Android background playback wiring", () => {
  const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

  it("declares a mediaPlayback foreground service", () => {
    const manifest = read("src-tauri/gen/android/app/src/main/AndroidManifest.xml");
    expect(manifest).toContain("android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK");
    expect(manifest).toMatch(
      /android:name="dev\.courseai\.mobilefiles\.BackgroundPlaybackService"[\s\S]*?android:foregroundServiceType="mediaPlayback"/,
    );
  });

  it("lets the frontend call the command and listen for its events", () => {
    const build = read("src-tauri/build.rs");
    for (const command of ["set_background_playback", "register_listener", "remove_listener"]) {
      expect(build).toContain(`"${command}"`);
    }
  });

  it("wraps the WebView and undoes wry's pause while playing in the background", () => {
    const activity = read("src-tauri/gen/android/app/src/main/java/dev/courseai/app/MainActivity.kt");
    expect(activity).toContain("override fun setContentView(view: View?)");
    expect(activity).toContain("BackgroundPlayback.wrap(this, view)");
    expect(activity).toContain("BackgroundPlayback.onActivityPaused()");
    expect(activity).toContain("BackgroundPlayback.onActivityStopped()");
  });
});
