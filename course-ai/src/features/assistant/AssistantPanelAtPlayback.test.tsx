import { act, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayer } from "@/stores/player";
import type { AssistantContext } from "@/lib/types";
import { AssistantPanelAtPlayback } from "./AssistantPanelAtPlayback";

const { panelRenders } = vi.hoisted(() => ({ panelRenders: [] as AssistantContext[] }));
vi.mock("./AssistantPanel", () => ({
  AssistantPanel: ({ context }: { context: AssistantContext }) => {
    panelRenders.push(context);
    return null;
  },
}));

const noop = () => {};
const lastRender = () => panelRenders[panelRenders.length - 1];

function renderPanel(context: AssistantContext) {
  return render(
    <AssistantPanelAtPlayback
      context={context}
      onNavigate={noop}
      onActionApplied={noop}
      compact={false}
      bottomNavigationVisible={false}
      launcherVisible={false}
    />,
  );
}

describe("AssistantPanelAtPlayback", () => {
  beforeEach(() => {
    panelRenders.length = 0;
    act(() => usePlayer.getState().setVideo("v1"));
  });

  it("把播放进度按整秒交给助手，同一秒里的进度更新不重渲染面板", () => {
    renderPanel({ course_id: "c1", video_id: "v1", position_ms: 0 });
    act(() => usePlayer.getState().setCurrentMs(12_100));
    expect(lastRender()?.position_ms).toBe(12_000);
    const rendersAfterFirstSecond = panelRenders.length;

    act(() => usePlayer.getState().setCurrentMs(12_350));
    act(() => usePlayer.getState().setCurrentMs(12_600));
    act(() => usePlayer.getState().setCurrentMs(12_850));
    expect(panelRenders.length).toBe(rendersAfterFirstSecond);

    act(() => usePlayer.getState().setCurrentMs(13_100));
    expect(lastRender()?.position_ms).toBe(13_000);
  });

  it("没有打开视频时不带播放进度，也不跟着进度重渲染", () => {
    renderPanel({ course_id: "c1", video_id: null, position_ms: null });
    const renders = panelRenders.length;
    act(() => usePlayer.getState().setCurrentMs(5_000));
    expect(panelRenders.length).toBe(renders);
    expect(lastRender()?.position_ms).toBeNull();
  });
});
