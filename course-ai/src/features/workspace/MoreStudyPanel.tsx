import { lazy, Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { edgeFade } from "@/lib/edgeFade";
import { queries } from "@/lib/queries";
import { ErrorBoundary } from "@/ui/ErrorBoundary";
import { TextSkeleton } from "@/ui/skeleton";

const QuizPanel = lazy(() =>
  import("./QuizPanel").then((module) => ({ default: module.QuizPanel })),
);
const SlidesPanel = lazy(() =>
  import("./SlidesPanel").then((module) => ({ default: module.SlidesPanel })),
);
const CodePanel = lazy(() =>
  import("./CodePanel").then((module) => ({ default: module.CodePanel })),
);
const MindmapPanel = lazy(() =>
  import("./MindmapPanel").then((module) => ({ default: module.MindmapPanel })),
);
const ClipsPanel = lazy(() =>
  import("./ClipsPanel").then((module) => ({ default: module.ClipsPanel })),
);
const RagSearchPanel = lazy(() =>
  import("./RagSearchPanel").then((module) => ({
    default: module.RagSearchPanel,
  })),
);
const CommentsPanel = lazy(() =>
  import("./CommentsPanel").then((module) => ({ default: module.CommentsPanel })),
);

type MoreView = "quiz" | "slides" | "code" | "mindmap" | "clips" | "search" | "comments";

const MORE_VIEW_KEYS: MoreView[] = [
  "quiz",
  "slides",
  "code",
  "mindmap",
  "clips",
  "search",
  "comments",
];
// 与一级 tab 同款图标语言（下划线式 + 图标），二级导航不再用另一套药丸样式。

/**
 * initialView：上层把存量「练习」一级标签迁进来时，落点直接定位到练习视图。
 * viewRequest：后台任务的「去导图 / 题目 / 课件」请求。面板可能是被这条请求刚拉起来的，
 * 那时再订阅事件已经晚了，所以由上层的 prop 驱动（nonce 变了就是新请求）。
 */
export function MoreStudyPanel({
  videoId,
  initialView,
  viewRequest,
}: {
  videoId: string;
  initialView?: MoreView;
  viewRequest?: { view: MoreView; nonce: number } | null;
}) {
  const { t } = useTranslation();
  const [view, setView] = useState<MoreView>(viewRequest?.view ?? initialView ?? "quiz");
  useEffect(() => {
    if (viewRequest) setView(viewRequest.view);
  }, [viewRequest]);
  // 「代码」只在课件里有代码的讲才摆出来。
  const code = useQuery(queries.lectureCode(videoId)).data;
  const hasCode = view === "code" || (code != null && (code.spots > 0 || code.snippets.length > 0));

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 二级切换用轻量胶囊，与上方一级的分段控件拉开层级（原先的下划线页签和分段控件
          叠在一起，两层导航长得像两套设计）。 */}
      <div className="ca-more-tabs flex-none border-b border-[var(--border-faint)] px-3 py-2">
        <div
          role="group"
          aria-label={t("morePanel.label")}
          ref={edgeFade}
          className="flex items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {MORE_VIEW_KEYS.filter((key) => key !== "code" || hasCode).map((key) => {
            return (
              <button
                key={key}
                type="button"
                aria-pressed={view === key}
                onClick={() => setView(key)}
                className={`ca-touch-44 flex h-8 flex-none items-center whitespace-nowrap justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors ${
                  view === key
                    ? "bg-[var(--surface-card-hover)] text-[var(--text-strong)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-normal)]"
                }`}
              >
                {t(`morePanel.${key}`)}
              </button>
            );
          })}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {/* 出错只换掉这一节：上面那排页签还在，切到别的照常用。 */}
        <ErrorBoundary scope={`more-${view}`} resetKey={`${videoId}:${view}`}>
          <Suspense
            fallback={
              <div className="p-4">
                <TextSkeleton lines={6} />
              </div>
            }
          >
            {view === "quiz" && <QuizPanel videoId={videoId} />}
            {view === "slides" && <SlidesPanel videoId={videoId} />}
            {view === "code" && <CodePanel key={videoId} videoId={videoId} />}
            {view === "mindmap" && <MindmapPanel videoId={videoId} />}
            {view === "clips" && <ClipsPanel videoId={videoId} />}
            {view === "search" && (
              <RagSearchPanel videoId={videoId} mode="search" />
            )}
            {view === "comments" && <CommentsPanel videoId={videoId} />}
          </Suspense>
        </ErrorBoundary>
      </div>
    </div>
  );
}
