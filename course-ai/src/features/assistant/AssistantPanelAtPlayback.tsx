import type { ComponentProps } from "react";
import { usePlayer } from "@/stores/player";
import type { AssistantContext } from "@/lib/types";
import { AssistantPanel } from "./AssistantPanel";

/**
 * 助手面板 + 当前播放进度。进度按整秒取：助手只需要知道大概播到哪儿（范围标签显示到秒），
 * 不必跟着播放器每秒 4 次的进度更新一起重渲染；首页本身也就不用订阅进度。
 */
export function AssistantPanelAtPlayback({
  context,
  ...props
}: ComponentProps<typeof AssistantPanel> & { context: AssistantContext }) {
  const hasVideo = context.video_id != null;
  const positionMs = usePlayer((s) => (hasVideo ? Math.floor(s.currentMs / 1000) * 1000 : 0));
  return (
    <AssistantPanel
      {...props}
      context={hasVideo ? { ...context, position_ms: positionMs } : context}
    />
  );
}
