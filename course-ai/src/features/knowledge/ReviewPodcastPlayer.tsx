import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Play, RefreshCw, Square, X } from "lucide-react";
import { ipc, type PodcastLine, type ReviewChapter } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { renderInlineMarkdown, type SourceRenderer } from "@/lib/renderMarkdown";
import { speechLang, useSpeech, useVoices, type SpeechItem } from "@/lib/speech";
import { formatRelativeTime } from "@/lib/time";
import { prefersReducedMotion } from "@/lib/viewTransition";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { Skeleton } from "@/ui/skeleton";

const SPEEDS = [1, 1.25, 1.5] as const;

/** 两个人的嗓音：有两个声音就分开用，只有一个时同学的音高一点。 */
const TONE: Record<PodcastLine["speaker"], { slot: number; pitch: number }> = {
  host: { slot: 0, pitch: 0.95 },
  guest: { slot: 1, pitch: 1.15 },
};

/** 每秒大约念几个字（中文按字、英文按字母）：估一个总时长给人心里有数。 */
function estimateMinutes(lines: PodcastLine[], speed: number): number {
  const text = lines.map((line) => line.say).join("");
  const perSecond = speechLang(text) === "zh-CN" ? 4.2 : 14;
  return Math.max(1, Math.round(text.length / perSecond / speed / 60));
}

/**
 * 复习播客（借鉴 open-notebook）：复习资料的一章改写成主讲和同学的对谈，系统语音分两个声音念。
 * 稿子跟着念到的那句走（主题色淡底，和文稿里正在播放的那句同一写法），点哪句的说话人从哪句念起；
 * 出处标签照样能跳回原片。没有系统语音时只给稿子，照着读也是一遍复习。
 */
export function ReviewPodcastPlayer({
  courseId,
  chapter,
  number,
  renderSource,
  onClose,
}: {
  courseId: string;
  chapter: ReviewChapter;
  /** 第几章（从 1 起），写在标题里。 */
  number: number;
  renderSource: SourceRenderer;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const key = qk.reviewPodcast(courseId, chapter.idx, chapter.generated_at);
  const podcast = useQuery({
    queryKey: key,
    queryFn: () => ipc.reviewBook.podcast(courseId, chapter.idx),
    staleTime: Infinity,
    retry: false,
  });
  const rewrite = useMutation({
    mutationFn: () => ipc.reviewBook.podcast(courseId, chapter.idx, true),
    onSuccess: (fresh) => queryClient.setQueryData(key, fresh),
  });
  const speech = useSpeech();
  const { stop } = speech;
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const lines = useMemo(() => podcast.data?.lines ?? [], [podcast.data]);
  const lang = speechLang(lines.map((line) => line.say).join(""));
  const voices = useVoices(lang);
  const listRef = useRef<HTMLOListElement>(null);

  // 换了稿子（重写）就不接着念旧的。
  useEffect(() => stop(), [lines, stop]);

  // 念到的那句滚进稿子的可视区：只滚稿子这一格，不带着整页跑。
  useEffect(() => {
    const list = listRef.current;
    if (speech.index == null || !list) return;
    const item = list.children[speech.index] as HTMLElement | undefined;
    if (!item) return;
    const top = item.offsetTop - list.offsetTop;
    if (top < list.scrollTop || top + item.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTo({ top: Math.max(0, top - 12), behavior: prefersReducedMotion() ? "auto" : "smooth" });
    }
  }, [speech.index]);

  function playFrom(start: number, rate = speed) {
    const items: SpeechItem[] = lines.map((line) => {
      const tone = TONE[line.speaker];
      return {
        text: line.say || line.text,
        voice: voices[tone.slot % Math.max(voices.length, 1)] ?? null,
        pitch: tone.pitch,
        rate,
      };
    });
    speech.speak(items, lang, start);
  }

  function changeSpeed(next: (typeof SPEEDS)[number]) {
    setSpeed(next);
    // 正在念就从这句按新速度接着念。
    if (speech.index != null) playFrom(speech.index, next);
  }

  const canSpeak = voices.length > 0 && lines.length > 0;
  const seekable = Object.assign(() => {}, { renderSource });

  return (
    <section
      aria-label={t("reviewBook.podcast.title", { n: number })}
      className="mt-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card)]"
    >
      {/* 窄了标题和关闭占第一行，语速、播放、重写在第二行；放得下时都在一行、关闭在最右（.ca-podcast-bar）。 */}
      <div className="@container border-b border-[var(--border-subtle)] px-3 py-2.5">
        <div className="ca-podcast-bar">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-[var(--text-strong)]">
              {t("reviewBook.podcast.title", { n: number })}
            </p>
            {podcast.data && (
              <p className="mt-0.5 text-xs tabular-nums text-[var(--text-faint)]">
                {t("reviewBook.podcast.meta", {
                  count: lines.length,
                  minutes: estimateMinutes(lines, speed),
                  time: formatRelativeTime(podcast.data.generated_at, Date.now(), i18n.language),
                })}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={() => {
              stop();
              onClose();
            }}
            aria-label={t("reviewBook.podcast.close")}
            title={t("reviewBook.podcast.close")}
            className="ca-podcast-close ca-icon-btn ca-touch-44 flex-none"
          >
            <X className="h-4 w-4" />
          </button>
          {canSpeak && (
            <>
              <div role="group" aria-label={t("reviewBook.podcast.speed")} className="flex items-center gap-0.5">
                {SPEEDS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={speed === value}
                    onClick={() => changeSpeed(value)}
                    className={`ca-touch-44 rounded-md px-1.5 py-0.5 text-xs tabular-nums transition ${
                      speed === value
                        ? "bg-[var(--surface-card-active)] text-[var(--text-strong)]"
                        : "text-[var(--text-muted)] hover:bg-[var(--surface-card-hover)]"
                    }`}
                  >
                    {value}×
                  </button>
                ))}
              </div>
              <Button
                type="button"
                size="sm"
                variant={speech.speaking ? "outline" : "primary"}
                onClick={() => (speech.speaking ? stop() : playFrom(0))}
                className="ca-touch-44 gap-1.5"
              >
                {speech.speaking ? <Square className="h-3 w-3" /> : <Play className="h-3.5 w-3.5" />}
                {speech.speaking ? t("reviewBook.podcast.stop") : t("reviewBook.podcast.play")}
              </Button>
            </>
          )}
          {podcast.data && (
            <button
              type="button"
              onClick={() => rewrite.mutate()}
              disabled={rewrite.isPending}
              aria-label={t("reviewBook.podcast.rewrite")}
              title={t("reviewBook.podcast.rewrite")}
              className="ca-icon-btn ca-touch-44 flex-none"
            >
              <RefreshCw className={`h-4 w-4 ${rewrite.isPending ? "animate-spin" : ""}`} />
            </button>
          )}
        </div>
      </div>

      {podcast.isPending || rewrite.isPending ? (
        <div className="space-y-2.5 px-3 py-3" role="status" aria-label={t("reviewBook.podcast.writing")}>
          <p className="text-xs text-[var(--text-muted)]">{t("reviewBook.podcast.writing")}</p>
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-11/12" />
          <Skeleton className="h-4 w-4/5" />
        </div>
      ) : podcast.isError || rewrite.isError ? (
        <div className="px-3 py-3">
          <ErrorNote
            error={rewrite.error ?? podcast.error}
            onRetry={() => (rewrite.isError ? rewrite.mutate() : void podcast.refetch())}
          />
        </div>
      ) : (
        <>
          {voices.length === 0 && (
            <p className="px-3 pt-2.5 text-xs leading-5 text-[var(--text-muted)]">{t("reviewBook.podcast.noVoice")}</p>
          )}
          <ol ref={listRef} className="ca-podcast-lines">
            {lines.map((line, index) => {
              const label = t(`reviewBook.podcast.speaker.${line.speaker}`);
              const current = speech.index === index;
              return (
                <li key={index} data-speaker={line.speaker} aria-current={current || undefined}>
                  {canSpeak ? (
                    <button
                      type="button"
                      className="ca-podcast-who"
                      onClick={() => playFrom(index)}
                      aria-label={t("reviewBook.podcast.playFrom", { n: index + 1, who: label })}
                      title={t("reviewBook.podcast.playFromHint")}
                    >
                      {label}
                    </button>
                  ) : (
                    <span className="ca-podcast-who">{label}</span>
                  )}
                  <span className="ca-podcast-said">
                    <span className={current ? "ca-podcast-current" : undefined}>
                      {renderInlineMarkdown(line.text, seekable)}
                    </span>
                  </span>
                </li>
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
}
