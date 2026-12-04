import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deepLinkUrl, useDeepLinks } from "./deepLinks";

const { invokeMock, listeners } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listeners: new Map<string, () => void>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((name: string, handler: () => void) => {
    listeners.set(name, handler);
    return Promise.resolve(() => listeners.delete(name));
  }),
}));

beforeEach(() => {
  invokeMock.mockReset();
  listeners.clear();
});

describe("deep links", () => {
  it("builds the same URL as the backend", () => {
    expect(deepLinkUrl("a b", 750_900)).toBe("coursepilot://open?video=a%20b&t=750");
  });

  it("opens the link waiting at startup, then each new one", async () => {
    invokeMock.mockResolvedValueOnce([{ video_id: "v1", ms: 3000, course_id: "c1" }]);
    const onOpen = vi.fn();
    renderHook(() => useDeepLinks(onOpen));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith({ video_id: "v1", ms: 3000, course_id: "c1" }));

    invokeMock.mockResolvedValueOnce([
      { video_id: "v2", ms: 0, course_id: "c1" },
      { video_id: "v3", ms: 9000, course_id: "c2" },
    ]);
    await waitFor(() => expect(listeners.has("deep-link")).toBe(true));
    listeners.get("deep-link")!();
    // 连点了好几条：只跳最后一条。
    await waitFor(() => expect(onOpen).toHaveBeenLastCalledWith({ video_id: "v3", ms: 9000, course_id: "c2" }));
    expect(onOpen).toHaveBeenCalledTimes(2);
  });
});
