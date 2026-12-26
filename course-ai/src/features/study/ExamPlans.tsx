import { useId, useMemo, useState } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { CalendarPlus, PencilLine, Plus, X } from "lucide-react";
import { ipc, type VideoProgress } from "@/lib/ipc";
import { queries } from "@/lib/queries";
import { isWatchedThrough, readPlaybackProgress } from "@/lib/playback";
import { displayTitle } from "@/lib/videoTitle";
import { humanizeError } from "@/lib/errors";
import { qk } from "@/lib/queryKeys";
import { planExam, type ExamDailyPlan, type ExamPlanEntry } from "@/lib/examPlan";
import { countSyllabus, syllabusStatus } from "@/lib/syllabus";
import type { Course, Video } from "@/lib/types";
import { Modal } from "@/ui/dialog";
import { ErrorNote } from "@/ui/ErrorNote";
import { Skeleton } from "@/ui/skeleton";
import { Button } from "@/ui/button";
import { Select } from "@/ui/select";
import { useOptionalShell } from "@/app/shell";
import { MockExam } from "./MockExam";
import { useCoursesMastery } from "./useCoursesMastery";
import { SyllabusMap } from "./SyllabusMap";
import { CalendarExportDialog } from "./CalendarExportDialog";

/** 一场考试最多考几门课（和后端 `exam_plans::MAX_COURSES` 一致）。 */
const MAX_COURSES = 8;

/**
 * 学习面板上的「考试倒数」：每场考试一行——还有几天、今天该看哪几讲、
 * 还剩几讲、考前留几天复习。点「开始」从今天该看的第一讲接着看。
 * 一场考试可以考几门课：没看完的讲按课的先后接起来排。
 */
export function ExamPlans({
  courses,
  progressRows,
  today,
  onResume,
  errorShownAbove = false,
}: {
  courses: Course[];
  progressRows: VideoProgress[];
  today: string;
  onResume: (courseId: string, videoId: string, positionSec: number) => void;
  /** 页面最上面已经说了为什么读不出来：这一节也没读出来就整节不出现，不再说一遍。 */
  errorShownAbove?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<ExamPlanEntry | "new" | null>(null);
  // 正在为哪场考试做模拟考。
  const [mockFor, setMockFor] = useState<CoveredExam | null>(null);
  const [calendarOpen, setCalendarOpen] = useState(false);
  // 正在看哪场考试的考纲。
  const [syllabusFor, setSyllabusFor] = useState<{ exam: CoveredExam; importFirst: boolean } | null>(null);
  const shell = useOptionalShell();

  const plansQuery = useQuery(queries.examPlans());
  const plans = useMemo(() => plansQuery.data ?? [], [plansQuery.data]);
  const briefs = useQuery(queries.syllabusBriefs());
  const withSyllabus = new Set((briefs.data ?? []).map((brief) => brief.exam_plan_id));
  // 存 / 删一场考试；完了重新拉一遍（顺序由后端排，课桌的小黑板也跟着换）。
  const save = useMutation({
    mutationFn: async (change: { save: ExamPlanEntry | Omit<ExamPlanEntry, "id"> } | { remove: string }) => {
      if ("remove" in change) await ipc.examPlans.remove(change.remove);
      else await ipc.examPlans.save(change.save);
    },
    onSuccess: async () => {
      setEditing(null);
      await queryClient.invalidateQueries({ queryKey: qk.examPlans() });
    },
  });

  // 考的课删了（或还没从别的设备同步过来）就先不算它；一门都不在的考试先不显示，库里那条留着无害。
  const exams = useMemo(
    () =>
      plans.flatMap((plan) => {
        const covered = plan.courseIds.flatMap((id) => courses.find((course) => course.id === id) ?? []);
        return covered.length === 0
          ? []
          : [{ plan, courses: covered, courseName: covered.map((course) => course.name).join(t("common.listSep")) }];
      }),
    [plans, courses, t],
  );
  // 每门有考试的课拉一次视频列表（按讲次排好），算出还没看完的那几讲。
  const courseIds = useMemo(
    () => [...new Set(exams.flatMap((exam) => exam.courses.map((course) => course.id)))],
    [exams],
  );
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

  const remainingOf = (covered: Course[]) =>
    covered.flatMap((course) => remainingByCourse.get(course.id) ?? []);
  if (courses.length === 0 || (errorShownAbove && plansQuery.isError)) return null;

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
            title={t("exams.addTitle")}
            className="inline-flex min-h-7 items-center gap-1 text-[length:var(--fs-sm)] text-[var(--text-muted)] transition hover:text-[var(--text-strong)]"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            {t("exams.add")}
          </button>
        </span>
      </div>

      {plansQuery.isError ? (
        // 读不出考试时别写「还没设考试」：用户会以为设过的考试丢了。
        <ErrorNote error={plansQuery.error} onRetry={() => void plansQuery.refetch()} className="mb-4" />
      ) : plansQuery.isPending ? (
        // 还没读出来先不说「设一个考试日」：设过的人会看见它闪一下。
        <Skeleton aria-label={t("common.loading")} className="h-14 w-full" />
      ) : exams.length === 0 ? (
        <p className="border-b border-[var(--border-faint)] pb-4 text-sm text-[var(--text-muted)]">
          {t("exams.empty")}
        </p>
      ) : (
        <ul className="divide-y divide-[var(--border-faint)] border-b border-[var(--border-faint)]">
          {exams.map((exam) => {
            const { plan } = exam;
            const remaining = remainingOf(exam.courses);
            const lists = exam.courses.map((course) => videoQueries[courseIds.indexOf(course.id)]);
            const loaded = lists.every((list) => list?.isSuccess);
            const failed = lists.find((list) => list?.isError);
            const daily = planExam(plan.date, today, remaining.length);
            const todays = daily.phase === "learn" ? remaining.slice(0, daily.perDay) : [];
            return (
              <li key={plan.id} className="ca-exam-row">
                <Countdown plan={daily} />
                <div className="min-w-0 flex-1">
                  <div title={plan.name} className="truncate font-[family-name:var(--font-display)] text-[length:var(--fs-md)] font-medium text-[var(--text-strong)]">
                    {plan.name}
                  </div>
                  {/* 课程名和日期单独一行：窄屏上和考试名挤在一行，两样都会被截掉。 */}
                  <div className="flex min-w-0 text-xs text-[var(--text-muted)]">
                    <span title={exam.courseName} className="min-w-0 truncate">
                      {exam.courseName}
                    </span>
                    <span className="flex-none whitespace-pre"> · </span>
                    <span className="flex-none font-[family-name:var(--font-mono)]">
                      {/* 今年的考试不写年份，窄屏上省下五个字符。 */}
                      {plan.date.slice(0, 4) === today.slice(0, 4) ? plan.date.slice(5) : plan.date}
                    </span>
                  </div>
                  {/* 今天看哪几讲是这一行最要紧的：最多折两行，不截成「03 …」。 */}
                  <div className="mt-1 line-clamp-2 text-sm text-[var(--text-normal)]">
                    {loaded
                      ? todayLine(daily, todays, t)
                      : // 视频列表读失败时说原因，不一直写「加载中…」。
                        failed
                        ? humanizeError(failed.error, i18n.language)
                        : t("common.loading")}
                  </div>
                  {loaded && daily.phase === "learn" && (
                    <div className="mt-0.5 text-xs text-[var(--text-muted)]">
                      {t("exams.remaining", { count: daily.remaining })}
                      {daily.reviewDays > 0 && ` · ${t("exams.reviewDays", { count: daily.reviewDays })}`}
                    </div>
                  )}
                  {daily.phase !== "past" && withSyllabus.has(plan.id) && (
                    <SyllabusLine examPlanId={plan.id} courseIds={exam.courses.map((course) => course.id)} />
                  )}
                </div>
                <div className="ca-exam-row-actions">
                  {todays[0] && (
                    <button
                      type="button"
                      onClick={() =>
                        onResume(todays[0].course_id, todays[0].id, readPlaybackProgress(todays[0].id).positionSec)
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
                      onClick={() => setMockFor(exam)}
                      className="relative min-h-7 flex-none rounded-md px-2 py-1 text-xs font-medium text-[var(--text-muted)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
                    >
                      {t("mockExam.entry")}
                    </button>
                  )}
                  {/* 考完的也能翻：考纲照样在，只是不再劝人导入。 */}
                  {briefs.data && (daily.phase !== "past" || withSyllabus.has(plan.id)) && (
                    <button
                      type="button"
                      onClick={() =>
                        setSyllabusFor({ exam, importFirst: !withSyllabus.has(plan.id) })
                      }
                      className="relative min-h-7 flex-none rounded-md px-2 py-1 text-xs font-medium text-[var(--text-muted)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)]"
                    >
                      {t(withSyllabus.has(plan.id) ? "syllabus.entryShort" : "syllabus.import")}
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
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {calendarOpen && (
        <CalendarExportDialog
          today={today}
          exams={exams.map((exam) => ({
            ...exam.plan,
            courseName: exam.courseName,
            remaining: remainingOf(exam.courses).length,
          }))}
          onClose={() => setCalendarOpen(false)}
        />
      )}

      {mockFor && (
        <MockExam
          courses={mockFor.courses}
          examName={mockFor.plan.name}
          syllabus={withSyllabus.has(mockFor.plan.id) ? mockFor.plan : null}
          onClose={() => setMockFor(null)}
          onJump={(courseId, videoId, startMs) => onResume(courseId, videoId, startMs / 1000)}
        />
      )}

      {syllabusFor && (
        <SyllabusMap
          exams={[syllabusFor.exam.plan]}
          courseName={syllabusFor.exam.courseName}
          importFirst={syllabusFor.importFirst}
          onClose={() => setSyllabusFor(null)}
          onJump={(courseId, videoId, startMs) => onResume(courseId, videoId, startMs / 1000)}
          onOpenConcept={(concept) => shell?.openConcept(concept.course_id, concept.id, concept.name)}
          onOpenKnowledge={(courseId) => shell?.openKnowledge(courseId)}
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
          onSave={(entry) => save.mutate({ save: entry })}
          onDelete={(id) => save.mutate({ remove: id })}
        />
      )}
    </section>
  );
}

/** 一场考试，和它考的、本机有的几门课。 */
interface CoveredExam {
  plan: ExamPlanEntry;
  courses: Course[];
  courseName: string;
}

/** 一行事实：考纲几条、掌握了几条。读出来之前不占地方，读不出也不报错（点「考纲」进去会说原因）。 */
function SyllabusLine({ examPlanId, courseIds }: { examPlanId: string; courseIds: string[] }) {
  const { t } = useTranslation();
  const view = useQuery(queries.syllabus(examPlanId));
  const mastery = useCoursesMastery(courseIds);
  if (!view.data || !mastery.ready) return null;
  const counts = countSyllabus(view.data.items.map((entry) => syllabusStatus(entry, mastery.byId)));
  return (
    <div className="mt-0.5 text-xs text-[var(--text-muted)]">
      {view.data.mapped_at == null
        ? t("exams.syllabusPending", { count: counts.total })
        : t("exams.syllabus", { count: counts.total, mastered: counts.mastered })}
    </div>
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
        titles: todays.map((video) => displayTitle(video.title)).join(t("common.listSep")),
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
  onSave: (entry: ExamPlanEntry | Omit<ExamPlanEntry, "id">) => void;
  onDelete: (id: string) => void;
}) {
  const { t } = useTranslation();
  const ids = { course: useId(), name: useId(), date: useId() };
  // 本机没有的课（没同步过来、在回收站里）不摆出来，保存时原样留着。
  const elsewhere = (entry?.courseIds ?? []).filter((id) => courses.every((course) => course.id !== id));
  const [picked, setPicked] = useState<string[]>(() => {
    const known = (entry?.courseIds ?? []).filter((id) => !elsewhere.includes(id));
    return known.length > 0 ? known : courses.slice(0, 1).map((course) => course.id);
  });
  const unpicked = courses.find((course) => !picked.includes(course.id));
  const [name, setName] = useState(entry?.name ?? t("exams.defaultName"));
  const [date, setDate] = useState(entry?.date ?? "");
  const valid = picked.length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(date);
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
        className="space-y-4 pt-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid) return;
          const fields = { courseIds: [...picked, ...elsewhere], name: name.trim() || t("exams.defaultName"), date };
          onSave(entry ? { id: entry.id, ...fields } : fields);
        }}
      >
        <div className="space-y-1.5">
          <label htmlFor={ids.course} className="block text-sm text-[var(--text-strong)]">
            {t("exams.course")}
          </label>
          <div className="space-y-2">
            {picked.map((courseId, index) => (
              // 按行号当 key：换一门课时下拉框还是原来那个，焦点不丢。
              <div key={index} className="flex items-center gap-1">
                <Select
                  id={index === 0 ? ids.course : undefined}
                  aria-label={index === 0 ? undefined : t("exams.courseN", { n: index + 1 })}
                  className="min-w-0 flex-1"
                  value={courseId}
                  onChange={(event) => {
                    const next = event.target.value;
                    setPicked((now) => now.map((id) => (id === courseId ? next : id)));
                  }}
                >
                  {courses
                    .filter((course) => course.id === courseId || !picked.includes(course.id))
                    .map((course) => (
                      <option key={course.id} value={course.id}>
                        {course.name}
                      </option>
                    ))}
                </Select>
                {picked.length > 1 && (
                  <button
                    type="button"
                    aria-label={t("exams.removeCourse", {
                      name: courses.find((course) => course.id === courseId)?.name ?? "",
                    })}
                    title={t("exams.removeCourse", {
                      name: courses.find((course) => course.id === courseId)?.name ?? "",
                    })}
                    onClick={() => setPicked((now) => now.filter((id) => id !== courseId))}
                    className="ca-icon-btn ca-touch-44 flex-none"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
            ))}
            {unpicked && picked.length + elsewhere.length < MAX_COURSES && (
              <button
                type="button"
                onClick={() => setPicked((now) => [...now, unpicked.id])}
                className="inline-flex min-h-7 items-center gap-1 text-[length:var(--fs-sm)] text-[var(--text-muted)] transition hover:text-[var(--text-strong)]"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                {t("exams.addCourse")}
              </button>
            )}
          </div>
        </div>
        <div className="space-y-1.5">
          <label htmlFor={ids.name} className="block text-sm text-[var(--text-strong)]">
            {t("exams.name")}
          </label>
          <input id={ids.name} className={field} maxLength={30} value={name} onChange={(event) => setName(event.target.value)} />
        </div>
        <div className="space-y-1.5">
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
        </div>
        {error != null && (
          <p role="alert" className="text-sm text-[var(--status-err)]">
            {humanizeError(error)}
          </p>
        )}
        <div className="flex items-center gap-2 pt-1">
          {entry && (
            <Button type="button" variant="ghost" disabled={busy} onClick={() => onDelete(entry.id)} className="-ml-3 text-[var(--status-err)]">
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
