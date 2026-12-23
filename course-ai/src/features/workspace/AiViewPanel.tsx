import { SummaryPanel } from "./SummaryPanel";
import { ChaptersPanel } from "./ChaptersPanel";
import { VideoAiUsage } from "./VideoAiUsage";

/** 「AI 看」标签页：上半区整体摘要，下半区分段总结（重点章节）。 */
export function AiViewPanel({ videoId }: { videoId: string }) {
  return (
    // 外面这层只用来量高度：太矮时两块不再各滚各的，整页一起滚（见 workbench.css）。
    <div className="ca-ai-view-box h-full min-h-0">
      <div className="ca-ai-view">
        <SummaryPanel videoId={videoId} />
        <ChaptersPanel videoId={videoId} />
        <VideoAiUsage videoId={videoId} />
      </div>
    </div>
  );
}
