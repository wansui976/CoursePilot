import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { BilibiliOnlineDialog } from "@/features/library/BilibiliOnlineDialog";
import { lectureOf, openBilibili } from "@/lib/onlineLecture";
import { readPlaybackProgress } from "@/lib/playback";
import { queries } from "@/lib/queries";
import { bilibiliSearchUrl } from "@/lib/syllabus";
import { formatMs } from "@/lib/time";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { GhostSelect } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";

/** 展开的那条是选中底，线和按钮的描边在上面看不清：结果垫一张白纸。 */
const SHEET = "divide-y divide-[var(--border-faint)] rounded-lg bg-[var(--surface-card)] px-3";

/**
 * 课里没讲的一条：在 B 站搜几个视频摆在原处，点「导入」取字幕整理成课程里的一讲，不下载。
 * 点标题先去 B 站看看讲得怎么样。
 */
export function BilibiliFinder({
  query,
  courses,
  initialCourseId,
  onOpen,
}: {
  query: string;
  /** 考到的几门课；不止一门时让人选导入到哪门。 */
  courses: { id: string; name: string }[];
  initialCourseId: string;
  onOpen: (courseId: string, videoId: string, startMs: number) => void;
}) {
  const { t } = useTranslation();
  const [courseId, setCourseId] = useState(initialCourseId);
  const [importing, setImporting] = useState<string | null>(null);
  const [imported, setImported] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const search = useQuery(queries.bilibiliSearch(query));
  const videos = useQuery(queries.videos(courseId)).data;

  if (search.isPending) {
    return (
      <div role="status" aria-label={t("common.loading")} className={`mt-2 ${SHEET}`}>
        {["w-3/5", "w-2/5", "w-1/2"].map((width) => (
          <div key={width} className="space-y-2 py-3">
            <Skeleton className={`h-3.5 ${width}`} />
            <Skeleton className="h-3 w-24" />
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="mt-2">
      {search.isError ? (
        <ErrorNote error={search.error} onRetry={() => void search.refetch()} />
      ) : search.data.length === 0 ? (
        <p className="py-2 text-sm text-[var(--text-muted)]">{t("syllabus.find.none")}</p>
      ) : (
        <>
          {courses.length > 1 && (
            <p className="flex items-center text-xs text-[var(--text-muted)]">
              {t("syllabus.find.into")}
              <GhostSelect
                aria-label={t("syllabus.find.into")}
                value={courseId}
                onChange={setCourseId}
                options={courses.map(({ id, name }) => ({ value: id, label: name }))}
              />
            </p>
          )}
          <ul aria-label={t("syllabus.find.results")} className={SHEET}>
            {search.data.map((hit) => {
              const lecture = lectureOf(videos, hit.url);
              return (
                <li key={hit.url} className="flex items-center gap-3 py-2">
                  <span className="min-w-0 flex-1">
                    <button
                      type="button"
                      title={hit.title}
                      className="ca-name line-clamp-2 break-words text-left hover:underline"
                      onClick={() => void openBilibili(hit.url)}
                    >
                      {hit.title}
                    </button>
                    <span className="block truncate text-xs leading-5 text-[var(--text-muted)]">
                      {[hit.uploader, hit.duration_secs ? formatMs(hit.duration_secs * 1000) : null]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                  {lecture ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="ca-touch-44 flex-none"
                      onClick={() => onOpen(courseId, lecture.id, readPlaybackProgress(lecture.id).positionSec * 1000)}
                    >
                      {t("onlineLecture.open")}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="ca-touch-44 flex-none"
                      aria-label={t("syllabus.find.import", { title: hit.title })}
                      onClick={(event) => {
                        buttonRef.current = event.currentTarget;
                        setImporting(hit.url);
                      }}
                    >
                      {t("bilibiliOnline.import")}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {imported && (
        <p role="status" className="mt-2 text-xs leading-5 text-[var(--text-muted)]">
          {t("syllabus.find.imported")}
        </p>
      )}
      <button type="button" className="ca-syllabus-edit-link mt-1 text-xs" onClick={() => void openUrl(bilibiliSearchUrl(query))}>
        {t("syllabus.find.more")}
      </button>
      {importing && (
        <BilibiliOnlineDialog
          courseId={courseId}
          initialLink={importing}
          autoStart
          onImported={() => setImported(true)}
          onClose={() => setImporting(null)}
          returnFocusRef={buttonRef}
        />
      )}
    </div>
  );
}
