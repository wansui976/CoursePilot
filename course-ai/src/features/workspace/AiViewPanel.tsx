import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { humanizeError } from "@/lib/errors";
import { queries } from "@/lib/queries";
import { LoadFailed } from "@/ui/LoadFailed";
import { SummaryPanel } from "./SummaryPanel";
import { ChaptersPanel } from "./ChaptersPanel";
import { VideoAiUsage } from "./VideoAiUsage";

/** 「AI 看」标签页：上半区整体摘要，下半区分段总结（重点章节）。 */
export function AiViewPanel({ videoId }: { videoId: string }) {
  const { i18n } = useTranslation();
  const summary = useQuery(queries.summary(videoId));
  const chapters = useQuery(queries.chapters(videoId));
  // 两节因为同一个原因都没读出来：整块说一次，不上下各写一遍。
  const sameFailure =
    summary.isLoadingError &&
    chapters.isLoadingError &&
    humanizeError(summary.error, i18n.language) === humanizeError(chapters.error, i18n.language);
  return (
    // 外面这层只用来量高度：太矮时两块不再各滚各的，整页一起滚（见 workbench.css）。
    <div className="ca-ai-view-box h-full min-h-0">
      <div className="ca-ai-view">
        {sameFailure ? (
          <LoadFailed
            error={summary.error}
            onRetry={() => {
              void summary.refetch();
              void chapters.refetch();
            }}
          />
        ) : (
          <>
            <SummaryPanel videoId={videoId} />
            <ChaptersPanel videoId={videoId} />
            <VideoAiUsage videoId={videoId} />
          </>
        )}
      </div>
    </div>
  );
}
