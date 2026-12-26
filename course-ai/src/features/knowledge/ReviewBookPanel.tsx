import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Headphones, RefreshCw, X } from "lucide-react";
import { ipc, type ReviewAppendix, type ReviewChapter, type ReviewOutcome, type ReviewProgress } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { taskMeta } from "@/lib/backgroundTasks";
import { renderMarkdown, type SourceRef } from "@/lib/renderMarkdown";
import { formatMs, formatRelativeTime } from "@/lib/time";
import { useClauseBreak } from "@/lib/clauseBreak";
import { useContainerWidth } from "@/lib/useContainerWidth";
import { displayTitle } from "@/lib/videoTitle";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { errorText } from "@/lib/errors";
import { ErrorNote } from "@/ui/ErrorNote";
import { LoadFailed } from "@/ui/LoadFailed";
import { Select } from "@/ui/select";
import { ReviewPodcastPlayer } from "./ReviewPodcastPlayer";
import { Skeleton } from "@/ui/skeleton";

const NO_SEEK = () => {};

const generateKey = (courseId: string) => ["review-book-generate", courseId] as const;

/** 按「## 小节」切开，每节单独渲染（出处标签的视频名按节重新显示一次）。 */
function splitSections(markdown: string): string[] {
  return markdown.split(/\n(?=## )/);
}

/** 附录里的小标题：衬线字，后面一道发丝线拉到边（和课程知识页同一写法）。 */
function AppendixHeading({ children }: { children: ReactNode }) {
  return (
    <h3 className="mt-6 flex items-center gap-3 font-[family-name:var(--font-display)] text-[length:var(--fs-card-title)] font-medium text-[var(--text-strong)]">
      <span className="flex-none">{children}</span>
      <span aria-hidden="true" className="h-px flex-1 bg-[var(--border-subtle)]" />
    </h3>
  );
}

/** 出自哪一章：小字淡色，跟在条目后面。 */
function ChapterNote({ chapter }: { chapter: string }) {
  return chapter ? (
    <span className="ca-t-2xs !leading-6 inline-block max-w-full truncate align-bottom text-[var(--text-faint)]" title={chapter}>
      {chapter}
    </span>
  ) : null;
}

/** 全课程附录：总览、三轮复习安排、公式速查、术语表、记忆闪卡。各章写完后由后端统一汇总。 */
function AppendixSection({ appendix, t }: { appendix: ReviewAppendix; t: (key: string) => string }) {
  return (
    <section aria-labelledby="review-appendix-title" className="@container scroll-mt-4 border-t border-[var(--border-subtle)] pt-6">
      <h2 id="review-appendix-title" className="font-[family-name:var(--font-display)] text-[length:var(--fs-subheading)] font-medium leading-snug text-[var(--text-strong)]">
        {t("reviewBook.appendixTitle")}
      </h2>
      {appendix.overview && (
        <p className="ca-reading mt-2 font-[family-name:var(--font-reading)] text-sm leading-7 text-[var(--text-normal)]">
          {appendix.overview}
        </p>
      )}

      {appendix.usage_guide.length > 0 && (
        <>
          <AppendixHeading>{t("reviewBook.usageGuide")}</AppendixHeading>
          <ol className="mt-2 divide-y divide-[var(--border-faint)]">
            {appendix.usage_guide.map((round, index) => (
              <li key={round.name || index} className="flex items-baseline gap-3 py-2">
                <span className="min-w-12 flex-none font-[family-name:var(--font-display)] text-sm font-medium text-[var(--text-strong)]">{round.name}</span>
                <span className="min-w-0 flex-1 font-[family-name:var(--font-reading)] text-sm leading-6 text-[var(--text-normal)]">{round.goal}</span>
                {round.duration && (
                  <span className="flex-none text-xs tabular-nums text-[var(--text-faint)]">
                    {round.duration}
                  </span>
                )}
              </li>
            ))}
          </ol>
        </>
      )}

      {appendix.formula_sheet.length > 0 && (
        <>
          <AppendixHeading>{t("reviewBook.formulaSheet")}</AppendixHeading>
          <ul className="mt-2 divide-y divide-[var(--border-faint)]">
            {appendix.formula_sheet.map((formula, index) => (
              <li key={formula.latex || index} className="py-2.5">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="font-[family-name:var(--font-display)] text-sm font-medium text-[var(--text-strong)]">{formula.name}</span>
                  <ChapterNote chapter={formula.chapter} />
                </div>
                <div className="ca-reading">{renderMarkdown(`$$\n${formula.latex}\n$$`, NO_SEEK)}</div>
                {formula.scene && <p className="text-xs leading-5 text-[var(--text-muted)]">{formula.scene}</p>}
              </li>
            ))}
          </ul>
        </>
      )}

      {appendix.glossary.length > 0 && (
        <>
          <AppendixHeading>{t("reviewBook.glossary")}</AppendixHeading>
          <dl className="mt-2 divide-y divide-[var(--border-faint)]">
            {appendix.glossary.map((entry, index) => (
              <div key={entry.term || index} className="grid items-baseline gap-x-4 gap-y-0.5 py-2 @md:grid-cols-[minmax(6rem,1fr)_3fr]">
                <dt className="font-[family-name:var(--font-display)] text-sm font-medium text-[var(--text-strong)]">
                  {entry.term}
                </dt>
                <dd className="font-[family-name:var(--font-reading)] text-sm leading-6 text-[var(--text-normal)]">
                  {entry.definition}{" "}
                  <ChapterNote chapter={entry.chapter} />
                </dd>
              </div>
            ))}
          </dl>
        </>
      )}

      {appendix.flash_cards.length > 0 && (
        <>
          <AppendixHeading>{t("reviewBook.flashCards")}</AppendixHeading>
          <div className="mt-3 grid items-start gap-2 @md:grid-cols-2">
            {appendix.flash_cards.map((card, index) => (
              <details
                key={card.front || index}
                className="group rounded-[var(--r-md)] border border-[var(--border-subtle)] font-[family-name:var(--font-reading)] text-sm leading-6 open:bg-[var(--surface-card)]"
              >
                <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-2 px-3 py-2 font-medium text-[var(--text-strong)] [&::-webkit-details-marker]:hidden">
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{card.front}</span>
                  <ChevronRight
                    aria-hidden="true"
                    className="h-3.5 w-3.5 flex-none text-[var(--text-faint)] transition-transform group-open:rotate-90 motion-reduce:transition-none"
                  />
                </summary>
                <div className="mx-3 border-t border-[var(--border-faint)] pb-2.5 pt-2">
                  <p className="whitespace-pre-wrap text-[var(--text-normal)] [overflow-wrap:anywhere]">{card.back}</p>
                  <ChapterNote chapter={card.chapter} />
                </div>
              </details>
            ))}
          </div>
        </>
      )}
    </section>
  );
}


/** 章名：折成两行时尽量在标点后面断；更长的照字数折，不逐个标点断成五六行。 */
function ChapterTitle({ id, title, children }: { id: string; title: string; children?: ReactNode }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useClauseBreak(ref, title);
  return (
    <h2
      ref={ref}
      id={id}
      className="min-w-0 flex-1 text-balance [overflow-wrap:anywhere] font-[family-name:var(--font-display)] text-[length:var(--fs-subheading)] font-medium leading-snug text-[var(--text-strong)]"
    >
      {title}
      {children}
    </h2>
  );
}

/**
 * 课程知识页的「复习资料」：整门课的笔记按知识逻辑重排成的分章复习资料。
 *
 * 生成在后台跑（React Query 的 mutation，切走页面照常跑，后台任务列表里看得到）；
 * 每写完一章就刷新一次，写好的章节立刻能读。应用重开后若后端还在跑，按课程 id 轮询接上。
 */
export function ReviewBookPanel({
  courseId,
  onJump,
}: {
  courseId: string;
  onJump: (videoId: string, startMs: number) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const wide = useContainerWidth(rootRef) === "wide";
  const [progress, setProgress] = useState<ReviewProgress | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  // 正在听哪一章的复习播客（一次只开一章）。
  const [podcastIdx, setPodcastIdx] = useState<number | null>(null);

  const bookKey = qk.reviewBook(courseId);
  const key = generateKey(courseId);
  const pendingHere =
    useMutationState({ filters: { mutationKey: key, exact: true, status: "pending" } }).length > 0;
  // 应用重开过、这一端没有对应的 mutation：问后端是不是还在跑，在跑就轮询到它结束。
  const { data: runningInBackend } = useQuery({
    queryKey: qk.reviewBookRunning(courseId),
    queryFn: () => ipc.reviewBook.running(courseId),
    enabled: !pendingHere,
    refetchInterval: (query) => (query.state.data ? 3000 : false),
  });
  const running = pendingHere || Boolean(runningInBackend);
  const {
    data: book,
    isLoading,
    isLoadingError: isError,
    error,
    refetch,
  } = useQuery({
    queryKey: bookKey,
    queryFn: () => ipc.reviewBook.get(courseId),
    refetchInterval: runningInBackend && !pendingHere ? 3000 : false,
  });

  // 后台那一趟跑完了：最后几章是在两次轮询之间写完的，再取一次。
  const wasRunningInBackend = useRef(false);
  useEffect(() => {
    if (wasRunningInBackend.current && !runningInBackend) void queryClient.invalidateQueries({ queryKey: bookKey });
    wasRunningInBackend.current = Boolean(runningInBackend);
  }, [runningInBackend, queryClient, bookKey]);

  const generate = useMutation<ReviewOutcome, unknown, number | null>({
    mutationKey: key,
    meta: taskMeta("review-book", { courseId }),
    mutationFn: (rewrite) => {
      setProgress(null);
      return ipc.reviewBook.generate(courseId, rewrite, (next) => {
        setProgress(next);
        // 每写完一章就刷新，写好的章节马上能读。
        if (next.stage === "chapters" && next.done > 0) void queryClient.invalidateQueries({ queryKey: bookKey });
      });
    },
    onSuccess: (outcome) =>
      setAnnouncement(
        outcome.canceled
          ? t("reviewBook.canceled")
          : outcome.failed > 0
            ? t("reviewBook.finishedWithFailures", { written: outcome.written, failed: outcome.failed })
            : outcome.written > 0
              ? t("reviewBook.finished", { count: outcome.written })
              : t("reviewBook.upToDate"),
      ),
    onSettled: () => {
      setProgress(null);
      void queryClient.invalidateQueries({ queryKey: bookKey });
    },
  });

  function start(rewrite: number | null = null) {
    if (running) return;
    setAnnouncement("");
    generate.mutate(rewrite);
  }

  const chapters = useMemo(() => book?.chapters ?? [], [book]);
  const staleCount = chapters.filter((chapter) => chapter.stale).length;
  const failedCount = chapters.filter((chapter) => chapter.error && !chapter.content_md).length;
  const unwritten = chapters.some((chapter) => !chapter.content_md);
  const needsUpdate = Boolean(book?.outline_stale) || Boolean(book?.appendix_stale) || staleCount > 0 || failedCount > 0 || unwritten;

  // 目录高亮：滚动时取「顶端已经越过」的最后一章。
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || chapters.length === 0) return;
    const onScroll = () => {
      const top = scroller.getBoundingClientRect().top + 96;
      let current = 0;
      chapters.forEach((chapter, index) => {
        const el = document.getElementById(`review-chapter-${chapter.idx}`);
        if (el && el.getBoundingClientRect().top <= top) current = index;
      });
      setActiveIdx(current);
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [chapters]);

  function scrollToChapter(index: number) {
    setActiveIdx(index);
    const reduceMotion =
      typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    document
      .getElementById(`review-chapter-${chapters[index]?.idx}`)
      ?.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
  }

  /**
   * 出处标签。同一节里接连出自同一个视频时只写时间，换了视频才写视频名——一节十来条要点
   * 条条挂着同一个长视频名，正文就淹没了。完整名字始终在 title / 读屏标签里。
   * renderMarkdown 按文档顺序同步渲染，所以「上一个标签是哪个视频」记在闭包里就行；每节一个闭包。
   */
  function sourceRenderer(chapter: ReviewChapter) {
    let lastVideo = "";
    return (refs: SourceRef[], key: string): ReactNode => (
      <span key={key} className="ca-review-sources">
        {refs.map((ref, index) => {
          const source = chapter.sources[ref.id];
          if (!source) return null;
          const ms = ref.ms ?? source.start_ms;
          const time = ms != null ? formatMs(ms) : "";
          const label = t("reviewBook.jumpToSource", { title: displayTitle(source.video_title), time });
          const showTitle = source.video_id !== lastVideo || !time;
          lastVideo = source.video_id;
          return (
            <button
              key={`${ref.id}-${index}`}
              type="button"
              className="ca-review-source"
              onClick={() => onJump(source.video_id, ms ?? 0)}
              aria-label={label}
              title={label}
            >
              {showTitle && <span className="ca-review-source-title">{displayTitle(source.video_title)}</span>}
              {time && <span className="tabular-nums">{time}</span>}
            </button>
          );
        })}
      </span>
    );
  }

  const progressText = !progress
    ? pendingHere
      ? t("reviewBook.preparing")
      : t("reviewBook.runningElsewhere")
    : progress.stage === "outline"
      ? t("reviewBook.outlining")
      : progress.stage === "appendix"
        ? t("reviewBook.appendixProgress")
        : t("reviewBook.writing", { done: progress.done, total: progress.total });
  const progressPercent =
    progress?.stage === "appendix" ? 94
      : progress?.stage === "chapters" && progress.total > 0 ? Math.round((progress.done / progress.total) * 88) + 8 : 8;

  return (
    <div ref={rootRef} className="relative flex min-h-0 min-w-0 flex-1">
      {wide && chapters.length > 0 && (
        <nav
          aria-label={t("reviewBook.toc")}
          className="w-60 flex-none overflow-y-auto border-r border-[var(--border-subtle)] px-3 py-5"
        >
          <p className="ca-nav-label px-2.5 pb-1">{t("reviewBook.toc")}</p>
          <ol className="space-y-0.5">
            {chapters.map((chapter, index) => (
              <li key={chapter.idx}>
                <button
                  type="button"
                  onClick={() => scrollToChapter(index)}
                  aria-current={activeIdx === index ? "location" : undefined}
                  className={`flex w-full items-baseline gap-2 rounded-md px-2.5 py-1.5 text-left text-[length:var(--fs-sm)] leading-5 transition-colors ${
                    activeIdx === index
                      ? "bg-[var(--surface-card-active)] font-medium text-[var(--text-strong)]"
                      : "text-[var(--text-muted)] hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
                  }`}
                >
                  <span className="flex-none tabular-nums text-[var(--text-faint)]">{index + 1}</span>
                  <span className="min-w-0 flex-1">{chapter.title}</span>
                  {(chapter.stale || (chapter.error && !chapter.content_md)) && (
                    <span aria-hidden="true" className="h-1.5 w-1.5 flex-none self-center rounded-full bg-[var(--status-warn)]" />
                  )}
                </button>
              </li>
            ))}
          </ol>
        </nav>
      )}

      <div ref={scrollRef} className="relative min-w-0 flex-1 overflow-y-auto px-4 py-5 sm:px-7 sm:py-6">
        <main className="mx-auto max-w-3xl space-y-6">
          <p className="sr-only" aria-live="polite">
            {announcement}
          </p>

          {running && (
            <div role="status" className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card)] p-4">
              <div className="flex items-center justify-between gap-3">
                <p className="min-w-0 truncate text-sm font-medium text-[var(--text-strong)]">{progressText}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void ipc.reviewBook.cancel(courseId)}
                  className="ca-touch-44 flex-none gap-1"
                >
                  <X className="h-3.5 w-3.5" />
                  {t("reviewBook.cancel")}
                </Button>
              </div>
              <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-panel)]">
                <div
                  className="ca-fill-ink h-full rounded-full transition-[width] duration-300 ease-out motion-reduce:transition-none"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>
            </div>
          )}
          {generate.isError && <ErrorNote error={generate.error} onRetry={() => start()} />}
          {!running && announcement && (
            <p className="text-sm text-[var(--text-muted)]">{announcement}</p>
          )}

          {isLoading ? (
            <div className="space-y-4">
              <Skeleton className="h-28 w-full rounded-xl" />
              <Skeleton className="h-5 w-48" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-5/6" />
            </div>
          ) : isError ? (
            <LoadFailed className="ca-page-center" error={error} onRetry={() => void refetch()} />
          ) : chapters.length === 0 ? (
            !running && (
              <div className="ca-page-center">
                <EmptyState
                  title={t("reviewBook.emptyTitle")}
                  description={
                    book && book.videos_with_notes === 0 ? t("reviewBook.noNotesDesc") : t("reviewBook.emptyDesc")
                  }
                  action={
                    book && book.videos_with_notes > 0 ? (
                      <div className="flex flex-col items-center gap-3">
                        <Button type="button" variant="primary" onClick={() => start()} className="ca-touch-44">
                          {t("reviewBook.generate")}
                        </Button>
                        <p className="text-xs leading-relaxed text-[var(--text-faint)]">{t("reviewBook.costHint")}</p>
                      </div>
                    ) : undefined
                  }
                />
              </div>
            )
          ) : (
            <>
              <section
                aria-labelledby="review-book-title"
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-4 sm:p-5"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 id="review-book-title" className="font-[family-name:var(--font-display)] text-[length:var(--fs-card-title)] font-medium text-[var(--text-strong)]">
                      {book?.title ?? t("reviewBook.tabReview")}
                    </h2>
                    <p className="mt-1 text-xs text-[var(--text-muted)]">
                      {t("reviewBook.meta", { chapters: chapters.length, videos: book?.videos_with_notes ?? 0 })}
                      {book?.generated_at != null &&
                        ` · ${t("reviewBook.generatedAt", { time: formatRelativeTime(book.generated_at) })}`}
                    </p>
                  </div>
                  {needsUpdate && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => start()}
                      disabled={running}
                      className="ca-touch-44 gap-1.5"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${running ? "animate-spin" : ""}`} />
                      {t("reviewBook.update")}
                    </Button>
                  )}
                </div>
                {(book?.outline_stale || staleCount > 0 || failedCount > 0) && (
                  <p className="mt-3 rounded-lg border border-[var(--status-warn)]/40 bg-[var(--status-warn-bg)] px-3 py-2 text-xs leading-5 text-[var(--status-warn)]">
                    {book?.outline_stale
                      ? t("reviewBook.outlineStale")
                      : [
                          staleCount > 0 ? t("reviewBook.staleChapters", { count: staleCount }) : "",
                          failedCount > 0 ? t("reviewBook.failedChapters", { count: failedCount }) : "",
                        ]
                          .filter(Boolean)
                          .join(t("common.sentenceSep"))}
                  </p>
                )}
                {(book?.videos_without_notes.length ?? 0) > 0 && (
                  <p className="mt-3 text-xs leading-5 text-[var(--text-faint)]">
                    {t("reviewBook.missingNotes", {
                      count: book!.videos_without_notes.length,
                      titles: book!.videos_without_notes.join(t("common.listSep")),
                    })}
                  </p>
                )}
              </section>

              {!wide && (
                <Select
                  aria-label={t("reviewBook.jumpToChapter")}
                  value={String(activeIdx)}
                  onChange={(event) => scrollToChapter(Number(event.target.value))}
                >
                  {chapters.map((chapter, index) => (
                    <option key={chapter.idx} value={index}>
                      {`${index + 1}. ${chapter.title}`}
                    </option>
                  ))}
                </Select>
              )}

              {chapters.map((chapter, index) => {
                const failed = chapter.error && !chapter.content_md;
                return (
                  <section
                    key={chapter.idx}
                    id={`review-chapter-${chapter.idx}`}
                    aria-labelledby={`review-chapter-title-${chapter.idx}`}
                    className="scroll-mt-4 border-t border-[var(--border-subtle)] pt-6 first-of-type:border-t-0"
                  >
                    <p className="text-xs font-medium text-[var(--text-faint)]">
                      {t("reviewBook.chapterLabel", { n: index + 1 })}
                    </p>
                    <div className="mt-1 flex items-center gap-2">
                      <ChapterTitle id={`review-chapter-title-${chapter.idx}`} title={chapter.title}>
                        {chapter.stale && (
                          <span className="ml-2 inline-block rounded-full border border-[var(--status-warn)]/40 px-2 align-middle text-[length:var(--fs-2xs)] font-medium leading-5 text-[var(--status-warn)]">
                            {t("reviewBook.staleBadge")}
                          </span>
                        )}
                      </ChapterTitle>
                      {chapter.content_md && (
                        <button
                          type="button"
                          onClick={() => setPodcastIdx(podcastIdx === chapter.idx ? null : chapter.idx)}
                          aria-pressed={podcastIdx === chapter.idx}
                          aria-label={t("reviewBook.podcast.listen")}
                          title={t("reviewBook.podcast.listen")}
                          className="ca-icon-btn ca-touch-44 flex-none"
                        >
                          <Headphones className="h-4 w-4" />
                        </button>
                      )}
                      {chapter.content_md && (
                        <button
                          type="button"
                          onClick={() => start(chapter.idx)}
                          disabled={running}
                          aria-label={t("reviewBook.rewrite")}
                          title={t("reviewBook.rewrite")}
                          className="ca-icon-btn ca-touch-44 flex-none"
                        >
                          <RefreshCw className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                    {chapter.intro && (
                      <p className="mt-1.5 text-sm leading-relaxed text-[var(--text-muted)]">{chapter.intro}</p>
                    )}
                    {chapter.content_md && podcastIdx === chapter.idx && (
                      <ReviewPodcastPlayer
                        courseId={courseId}
                        chapter={chapter}
                        number={index + 1}
                        renderSource={sourceRenderer(chapter)}
                        onClose={() => setPodcastIdx(null)}
                      />
                    )}
                    {chapter.content_md ? (
                      <div className="ca-reading ca-review-chapter mt-3">
                        {splitSections(chapter.content_md).map((part, partIndex) => (
                          <Fragment key={partIndex}>
                            {renderMarkdown(part, NO_SEEK, undefined, { renderSource: sourceRenderer(chapter) })}
                          </Fragment>
                        ))}
                      </div>
                    ) : failed ? (
                      <div className="mt-3 rounded-lg border border-[var(--status-err)]/40 px-3 py-2.5">
                        <p className="text-sm leading-relaxed text-[var(--status-err)]">
                          {t("reviewBook.chapterFailed", { error: errorText(chapter.error) })}
                        </p>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => start(chapter.idx)}
                          disabled={running}
                          className="ca-touch-44 mt-2"
                        >
                          {t("reviewBook.retry")}
                        </Button>
                      </div>
                    ) : running ? (
                      <div className="mt-4 space-y-2.5" aria-hidden="true">
                        <Skeleton className="h-4 w-full" />
                        <Skeleton className="h-4 w-11/12" />
                        <Skeleton className="h-4 w-4/5" />
                      </div>
                    ) : (
                      <p className="mt-3 text-sm text-[var(--text-muted)]">{t("reviewBook.notWritten")}</p>
                    )}
                  </section>
                );
              })}
              {book?.appendix && <AppendixSection appendix={book.appendix} t={t} />}
              {book?.appendix_error && !running && (
                <p role="status" className="text-xs leading-5 text-[var(--status-warn)]">
                  {t("reviewBook.appendixError", { error: book.appendix_error })}
                </p>
              )}
              {book?.appendix_stale && !running && (
                <p className="text-xs text-[var(--text-muted)]">
                  {t(book.appendix ? "reviewBook.appendixStale" : "reviewBook.appendixPending")}
                </p>
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
