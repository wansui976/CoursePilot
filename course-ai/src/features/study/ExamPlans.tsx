import { useId, useMemo, useState } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { CalendarPlus, PencilLine, Plus } from "lucide-react";
import { ipc, type VideoProgress } from "@/lib/ipc";
import { queries } from "@/lib/queries";
import { isWatchedThrough, readPlaybackProgress } from "@/lib/playback";
import { displayTitle } from "@/lib/videoTitle";
import { humanizeError } from "@/lib/errors";
import {
  EXAM_PLANS_KEY,
  EXAM_PLANS_QUERY,
  parseExamPlans,
  planExam,
  type ExamDailyPlan,
  type ExamPlanEntry,
} from "@/lib/examPlan";
import type { Course, Video } from "@/lib/types";
import { Modal } from "@/ui/dialog";
import { Button } from "@/ui/button";
import { Select } from "@/ui/select";
import { MockExam } from "./MockExam";
import { CalendarExportDialog } from "./CalendarExportDialog";

/**
 * 学习面板上的「考试倒数」：每门设了考试日的课一行——还有几天、今天该看哪几讲、
 * 还剩几讲、考前留几天复习。点「开始」从今天该看的第一讲接着看。
 */
export function ExamPlans({
  courses,
  progressRows,
  today,
  onResume,
}: {
  courses: Course[];
  progressRows: VideoProgress[];
  today: string;
  onResume: (courseId: string, videoId: string, positionSec: number) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<ExamPlanEntry | "new" | null>(null);
  // 正在为哪场考试做模拟考。
  const [mockFor, setMockFor] = useState<ExamPlanEntry | null>(null);
  const [calendarOpen, setCalendarOpen] = useState(false);

  const plansQuery = useQuery({
    queryKey: EXAM_PLANS_QUERY,
    queryFn: async () => parseExamPlans(await ipc.settings.get(EXAM_PLANS_KEY)),
  });
  const plans = useMemo(() => plansQuery.data ?? [], [plansQuery.data]);
  const save = useMutation({
    mutationFn: async (next: ExamPlanEntry[]) => {
      await ipc.settings.set(EXAM_PLANS_KEY, JSON.stringify(next));
      return next;
    },
    onSuccess: (next) => {
      queryClient.setQueryData(EXAM_PLANS_QUERY, parseExamPlans(JSON.stringify(next)));
      setEditing(null);
    },
  });

  // 每门有考试的课拉一次视频列表（按讲次排好），算出还没看完的那几讲。
  const courseIds = useMemo(() => [...new Set(plans.map((plan) => plan.courseId))], [plans]);
  const videoQueries = useQueries({
    queries: courseIds.map((courseId) => queries.videos(courseId)),
  });
  const stored = useMemo(
    () => new Map(progressRows.map((row) => [row.video_id, row])),
    [progressRows],
  );
  const remainingByCourse = useMemo(() => {
    const map = new Map<string, Video[]>();
    courseIds.forEach((courseId, index) => {
      const videos = (videoQueries[index]?.data ?? []) as Video[];
      map.set(
        courseId,
        videos.filter((video) => !isWatchedThrough(video.id, stored.get(video.id))),
      );
    });
    return map;
  }, [courseIds, stored, videoQueries]);

  const courseName = (id: string) => courses.find((course) => course.id === id)?.name ?? "";
  // 课程删了，它的考试也就不显示了（设置里那条留着无害，再建同 id 的课不会发生）。
  const visible = plans.filter((plan) => courses.some((course) => course.id === plan.courseId));
  if (courses.length === 0) return null;

  return (
    <section aria-labelledby="dashboard-exams-title">
      <div className="ca-section-head">
        <h2 id="dashboard-exams-title">{t("exams.title")}</h2>
        {/* 两个钮挨着，不用 .ca-hit-expand（会互相盖住），靠自身高度撑够 28px。 */}
        <span className="ca-section-more flex items-center gap-3">
          <button
            type="button"
            onClick={() => setCalendarOpen(true)}
            className="inline-flex min-h-7 items-center gap-1 text-[length:var(--fs-sm)] text-[var(--text-muted)] transition hover:text-[var(--text-strong)]"
          >
            <CalendarPlus className="h-3.5 w-3.5" aria-hidden="true" />
            {t("calendarExport.entry")}
          </button>
          <button
            type="button"
            onClick={() => setEditing("new")}
            className="inline-flex min-h-7 items-center gap-1 text-[length:var(--fs-sm)] text-[var(--text-muted)] transition hover:text-[var(--text-strong)]"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            {t("exams.add")}
          </button>
        </span>
      </div>

      {visible.length === 0 ? (
        <p className="border-b border-[var(--border-faint)] pb-4 text-sm text-[var(--text-muted)]">
          {t("exams.empty")}
        </p>
      ) : (
        <ul className="divide-y divide-[var(--border-faint)] border-b border-[var(--border-faint)]">
          {visible.map((plan) => {
            const remaining = remainingByCourse.get(plan.courseId) ?? [];
            const loaded = videoQueries[courseIds.indexOf(plan.courseId)]?.isSuccess ?? false;
            const daily = planExam(plan.date, today, remaining.length);
            const todays = daily.phase === "learn" ? remaining.slice(0, daily.perDay) : [];
            return (
              <li key={plan.id} className="flex items-start gap-4 py-3">
                <Countdown plan={daily} />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-[family-name:var(--font-display)] text-[length:var(--fs-md)] font-medium text-[var(--text-strong)]">
                    {plan.name}
                  </div>
                  {/* 课程名和日期单独一行：窄屏上和考试名挤在一行，两样都会被截掉。 */}
                  <div className="truncate text-xs text-[var(--text-muted)]">
                    {courseName(plan.courseId)} ·{" "}
                    <span className="font-[family-name:var(--font-mono)]">
                      {/* 今年的考试不写年份，窄屏上省下五个字符。 */}
                      {plan.date.slice(0, 4) === today.slice(0, 4) ? plan.date.slice(5) : plan.date}
                    </span>
                  </div>
                  {/* 今天看哪几讲是这一行最要紧的：最多折两行，不截成「03 …」。 */}
                  <div className="mt-1 line-clamp-2 text-sm text-[var(--text-normal)]">
                    {loaded ? todayLine(daily, todays, t) : t("common.loading")}
                  </div>
                  {loaded && daily.phase === "learn" && (
                    <div className="mt-0.5 text-xs text-[var(--text-muted)]">
                      {t("exams.remaining", { count: daily.remaining })}
                      {daily.reviewDays > 0 && ` · ${t("exams.reviewDays", { count: daily.reviewDays })}`}
                    </div>
                  )}
                </div>
                {todays[0] && (
                  <button
                    type="button"
                    onClick={() =>
                      onResume(plan.courseId, todays[0].id, readPlaybackProgress(todays[0].id).positionSec)
                    }
                    className="ca-hit-expand relative flex-none rounded-md px-2 py-1 text-xs font-medium text-[var(--text-muted)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
                  >
                    {t("exams.start")}
                  </button>
                )}
                {daily.phase !== "past" && (
                  // 挨着「开始」和编辑钮，不用 .ca-hit-expand（会互相盖住），靠自身高度撑够 28px。
                  <button
                    type="button"
                    onClick={() => setMockFor(plan)}
                    className="relative min-h-7 flex-none rounded-md px-2 py-1 text-xs font-medium text-[var(--text-muted)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
                  >
                    {t("mockExam.entry")}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setEditing(plan)}
                  aria-label={t("exams.edit", { name: plan.name })}
                  title={t("exams.edit", { name: plan.name })}
                  className="ca-hit-expand relative grid h-7 w-7 flex-none place-items-center rounded-md text-[var(--text-faint)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
                >
                  <PencilLine className="h-3.5 w-3.5" />
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {calendarOpen && (
        <CalendarExportDialog
          today={today}
          exams={visible.map((plan) => ({
            ...plan,
            courseName: courseName(plan.courseId),
            remaining: (remainingByCourse.get(plan.courseId) ?? []).length,
          }))}
          onClose={() => setCalendarOpen(false)}
        />
      )}

      {mockFor && (
        <MockExam
          courseId={mockFor.courseId}
          courseName={courseName(mockFor.courseId)}
          examName={mockFor.name}
          onClose={() => setMockFor(null)}
          onJump={(videoId, startMs) => onResume(mockFor.courseId, videoId, startMs / 1000)}
        />
      )}

      {editing && (
        <ExamDialog
          key={editing === "new" ? "new" : editing.id}
          entry={editing === "new" ? null : editing}
          courses={courses}
          today={today}
          busy={save.isPending}
          error={save.error}
          onClose={() => setEditing(null)}
          onSave={(entry) => {
            const others = plans.filter((plan) => plan.id !== entry.id);
            save.mutate([...others, entry]);
          }}
          onDelete={(id) => save.mutate(plans.filter((plan) => plan.id !== id))}
        />
      )}
    </section>
  );
}

function todayLine(
  daily: ExamDailyPlan,
  todays: Video[],
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  switch (daily.phase) {
    case "learn":
      return t("exams.todayLectures", {
        count: todays.length,
        titles: todays.map((video) => displayTitle(video.title)).join("、"),
      });
    case "review":
      return t("exams.allWatched");
    case "today":
      return t("exams.examToday");
    case "past":
      return t("exams.examPast");
  }
}

/** 左边的倒数：衬线大数字（和统计数字一个写法）。 */
function Countdown({ plan }: { plan: ExamDailyPlan }) {
  const { t } = useTranslation();
  const label =
    plan.phase === "today"
      ? t("exams.todayShort")
      : plan.phase === "past"
        ? t("exams.pastShort")
        : null;
  return (
    <div className="w-14 flex-none text-center">
      {label ? (
        <span className="font-[family-name:var(--font-display)] text-[length:var(--fs-md)] text-[var(--text-muted)]">{label}</span>
      ) : (
        <>
          <span className="ca-dashboard-stat-value block">{plan.daysLeft}</span>
          <span className="block text-xs text-[var(--text-muted)]">{t("exams.days")}</span>
        </>
      )}
    </div>
  );
}

function newId() {
  return Math.random().toString(36).slice(2, 10);
}

function ExamDialog({
  entry,
  courses,
  today,
  busy,
  error,
  onClose,
  onSave,
  onDelete,
}: {
  entry: ExamPlanEntry | null;
  courses: Course[];
  today: string;
  busy: boolean;
  error: unknown;
  onClose: () => void;
  onSave: (entry: ExamPlanEntry) => void;
  onDelete: (id: string) => void;
}) {
  const { t } = useTranslation();
  const ids = { course: useId(), name: useId(), date: useId() };
  const [courseId, setCourseId] = useState(entry?.courseId ?? courses[0]?.id ?? "");
  const [name, setName] = useState(entry?.name ?? t("exams.defaultName"));
  const [date, setDate] = useState(entry?.date ?? "");
  const valid = courseId !== "" && /^\d{4}-\d{2}-\d{2}$/.test(date);
  const field =
    "w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm text-[var(--text-strong)] outline-none transition-colors hover:border-[var(--border-strong)] focus-visible:border-[var(--focus-ring)]";

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      locked={busy}
      title={entry ? t("exams.editTitle") : t("exams.addTitle")}
      description={t("exams.dialogHint")}
    >
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid) return;
          onSave({ id: entry?.id ?? newId(), courseId, name: name.trim() || t("exams.defaultName"), date });
        }}
      >
        <label htmlFor={ids.course} className="block text-sm text-[var(--text-strong)]">
          {t("exams.course")}
        </label>
        <Select id={ids.course} value={courseId} onChange={(event) => setCourseId(event.target.value)}>
          {courses.map((course) => (
            <option key={course.id} value={course.id}>
              {course.name}
            </option>
          ))}
        </Select>
        <label htmlFor={ids.name} className="block text-sm text-[var(--text-strong)]">
          {t("exams.name")}
        </label>
        <input id={ids.name} className={field} value={name} onChange={(event) => setName(event.target.value)} />
        <label htmlFor={ids.date} className="block text-sm text-[var(--text-strong)]">
          {t("exams.date")}
        </label>
        <input
          id={ids.date}
          type="date"
          min={entry ? undefined : today}
          className={`${field} font-[family-name:var(--font-mono)]`}
          value={date}
          onChange={(event) => setDate(event.target.value)}
        />
        {error != null && (
          <p role="alert" className="text-sm text-[var(--status-err)]">
            {humanizeError(error)}
          </p>
        )}
        <div className="flex items-center gap-2 pt-2">
          {entry && (
            <Button type="button" variant="ghost" disabled={busy} onClick={() => onDelete(entry.id)} className="text-[var(--status-err)]">
              {t("exams.delete")}
            </Button>
          )}
          <span className="flex-1" />
          <Button type="button" variant="default" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !valid}>
            {t("exams.save")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
