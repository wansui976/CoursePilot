import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ChevronDown, X } from "lucide-react";
import {
  ipc,
  type ConceptMastery,
  type SyllabusConcept,
  type SyllabusEntry,
  type SyllabusView,
} from "@/lib/ipc";
import { useOptionalShell } from "@/app/shell";
import { edgeFade } from "@/lib/edgeFade";
import { isAppError } from "@/lib/ipc/error";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { formatMs } from "@/lib/time";
import { displayTitle } from "@/lib/videoTitle";
import {
  bestRecord,
  countSyllabus,
  groupBySection,
  likelyCourse,
  matchesFilter,
  syllabusStatus,
  type SyllabusFilter,
  type SyllabusStatus,
} from "@/lib/syllabus";
import { evidenceRows } from "@/lib/conceptEvidence";
import { EvidenceRows } from "@/ui/EvidenceRows";
import { useInlineAsk } from "@/stores/inlineAsk";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorNote } from "@/ui/ErrorNote";
import { LoadFailed } from "@/ui/LoadFailed";
import { Skeleton } from "@/ui/skeleton";
import { BilibiliFinder } from "./BilibiliFinder";
import { SyllabusImportDialog } from "./SyllabusImportDialog";
import { SyllabusMatchEditor } from "./SyllabusMatchEditor";
import { useCoursesMastery } from "./useCoursesMastery";

type Remembered = { filter: SyllabusFilter; expanded: string | null; scrollTop: number };
/** 点知识点、点时间戳会离开这一页；回来时还停在刚才那一条。只在这次打开应用里记着。 */
const remembered = new Map<string, Remembered>();

/**
 * 考纲对照（整屏）：考纲一条一条列开，每条写课里讲没讲到、掌握没有；
 * 展开看对上了哪些知识点、讲在哪一刻，课里没讲的给两条出路。
 */
export function SyllabusMap({
  exams,
  initialExamId,
  courseName,
  importFirst = false,
  onClose,
  onJump,
  onOpenConcept,
  onOpenKnowledge,
}: {
  /** 考到这门课的考试；一场以上时页头下面选哪一场。 */
  exams: { id: string; name: string }[];
  /** 先开哪一场；不给就第一场。 */
  initialExamId?: string;
  /** 考纲读出来之前页头先写的课程名；读出来以后照它考的几门课写。 */
  courseName: string;
  /** 打开就弹导入框（考试倒数里点的是「导入考纲」）。 */
  importFirst?: boolean;
  onClose: () => void;
  onJump: (courseId: string, videoId: string, startMs: number) => void;
  onOpenConcept: (concept: SyllabusConcept) => void;
  /** 去一门课的课程知识页分析课程。 */
  onOpenKnowledge: (courseId: string) => void;
}) {
  const { t } = useTranslation();
  const [examId, setExamId] = useState(initialExamId ?? exams[0]?.id ?? "");
  const [importing, setImporting] = useState(importFirst);
  const contentRef = useRef<HTMLDivElement>(null);
  const shell = useOptionalShell();
  const exam = exams.find((one) => one.id === examId);
  const view = useQuery({
    ...queries.syllabus(examId),
    // 正在对照（可能是上次打开时点的）：隔两秒看一眼好了没有。
    refetchInterval: (query) => (query.state.data?.running ? 2000 : false),
  });
  const courseNames = view.data?.courses.map((course) => course.name).join(t("common.listSep")) ?? courseName;
  const title = exam ? t("syllabus.titleFor", { name: exam.name }) : t("syllabus.entry");

  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 ca-page" />
        <Dialog.Content
          aria-modal="true"
          aria-describedby={undefined}
          ref={contentRef}
          tabIndex={-1}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            contentRef.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            // 正在改一条对上的知识点：Esc 先收起候选、再收起那个框，不关整页。
            if (event.target instanceof Element && event.target.closest("[data-syllabus-edit]")) {
              event.preventDefault();
            }
          }}
          style={{
            paddingTop: "var(--safe-top)",
            paddingRight: "var(--safe-right)",
            paddingBottom: "var(--safe-bottom)",
            paddingLeft: "var(--safe-left)",
          }}
          className="fixed inset-0 z-50 flex flex-col ca-page outline-none"
        >
          <header className="ca-full-head">
            <span className="min-w-0">
              <Dialog.Title className="ca-full-title block" title={title}>
                {title}
              </Dialog.Title>
              {courseNames && (
                <span title={courseNames} className="block truncate text-xs text-[var(--text-muted)]">{courseNames}</span>
              )}
            </span>
            <span className="flex flex-none items-center gap-1">
              {view.data && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="ca-touch-44"
                  onClick={() => setImporting(true)}
                >
                  {t("syllabus.edit")}
                </Button>
              )}
              <button
                type="button"
                onClick={onClose}
                aria-label={t("common.close")}
                className="ca-icon-btn ca-touch-44 flex-none"
              >
                <X className="h-4 w-4" />
              </button>
            </span>
          </header>
          {exams.length > 1 && (
            <div ref={edgeFade} className="flex-none overflow-x-auto px-4 pb-1 [scrollbar-width:none] sm:px-7 [&::-webkit-scrollbar]:hidden">
              <div className="mx-auto w-full max-w-[860px]">
                <div role="group" aria-label={t("syllabus.pickExam")} className="ca-kn-view">
                  {exams.map((one) => (
                    <button
                      key={one.id}
                      type="button"
                      aria-pressed={one.id === examId}
                      onClick={() => setExamId(one.id)}
                      className="whitespace-nowrap"
                    >
                      {one.name}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
          {!exam ? (
            <div className="grid flex-1 place-items-center px-4">
              <EmptyState
                title={t("syllabus.noExamTitle")}
                description={t("syllabus.noExamHint")}
                action={
                  shell ? (
                    <Button
                      type="button"
                      variant="primary"
                      onClick={() => {
                        onClose();
                        shell.openMainView("dashboard");
                      }}
                    >
                      {t("syllabus.goSetExam")}
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : view.isPending ? (
            <div className="flex-1 px-4 pt-4 sm:px-7" role="status" aria-label={t("common.loading")}>
              <div className="mx-auto w-full max-w-[860px] space-y-5">
                {/* 照着真内容画：三个数、一组条目，读出来不跳。 */}
                <div className="flex gap-7">
                  {[0, 1, 2].map((index) => (
                    <div key={index} className="space-y-2.5">
                      <Skeleton className="h-6 w-9" />
                      <Skeleton className="h-3 w-12" />
                    </div>
                  ))}
                </div>
                <Skeleton className="h-8 w-52" />
                <div className="pt-2">
                  <Skeleton className="h-4 w-24" />
                  <div className="mt-2 divide-y divide-[var(--border-faint)] border-b border-[var(--border-faint)]">
                    {["w-1/2", "w-2/5", "w-1/2", "w-1/3", "w-3/5", "w-2/5"].map((width, index) => (
                      <div key={index} className="flex h-[43px] items-center justify-between px-2">
                        <Skeleton className={`h-3.5 ${width}`} />
                        <Skeleton className="h-3 w-8" />
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          ) : view.isError ? (
            <LoadFailed className="flex-1" error={view.error} onRetry={() => void view.refetch()} />
          ) : view.data ? (
            <SyllabusBody
              key={examId}
              view={view.data}
              examName={exam.name}
              onLeave={onClose}
              onJump={onJump}
              onOpenConcept={onOpenConcept}
              onOpenKnowledge={onOpenKnowledge}
            />
          ) : (
            <div className="grid flex-1 place-items-center px-4">
              <EmptyState
                title={t("syllabus.emptyTitle")}
                description={t("syllabus.emptyHint")}
                action={
                  <Button type="button" variant="primary" onClick={() => setImporting(true)}>
                    {t("syllabus.import")}
                  </Button>
                }
              />
            </div>
          )}
          {exam && importing && !view.isPending && (
            <SyllabusImportDialog
              key={examId}
              examPlanId={examId}
              current={view.data ?? null}
              onClose={() => {
                setImporting(false);
                // 从「导入考纲」进来又没导：不留一张空页面。
                if (importFirst && !view.data) onClose();
              }}
              onSaved={() => setImporting(false)}
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function SyllabusBody({
  view,
  examName,
  onLeave,
  onJump,
  onOpenConcept,
  onOpenKnowledge,
}: {
  view: SyllabusView;
  examName: string;
  onLeave: () => void;
  onJump: (courseId: string, videoId: string, startMs: number) => void;
  onOpenConcept: (concept: SyllabusConcept) => void;
  onOpenKnowledge: (courseId: string) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const examPlanId = view.exam_plan_id;
  const kept = remembered.get(examPlanId);
  const [filter, setFilter] = useState<SyllabusFilter>(kept?.filter ?? "all");
  const [expanded, setExpanded] = useState<string | null>(kept?.expanded ?? null);
  // 正在改哪一条对上的知识点；收起、换一条就不改了。
  const [editing, setEditing] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  // 对着眼前这份存：滚动位置在离开时读容器会是 0，滚的时候就记下。
  const position = useRef(kept?.scrollTop ?? 0);
  useEffect(() => {
    remembered.set(examPlanId, { filter, expanded, scrollTop: position.current });
  }, [examPlanId, filter, expanded]);
  useEffect(() => {
    if (scrollRef.current && position.current > 0) scrollRef.current.scrollTop = position.current;
  }, []);

  const mastery = useCoursesMastery(view.courses.map((course) => course.id));
  const masteryById = mastery.byId;
  const many = view.courses.length > 1;
  // 课里没讲的，拿去问助手、上 B 站搜时说清是哪门课的；考几门课的说不准是哪门，就说哪场考试。
  const about = many ? examName : (view.courses[0]?.name ?? "");
  const unanalyzed = view.courses.filter((course) => course.concepts === 0);
  const analyzed = view.courses.length > unanalyzed.length;
  const rows = useMemo(
    () => view.items.map((entry) => ({ ...entry, status: syllabusStatus(entry, masteryById) })),
    [view.items, masteryById],
  );
  const counts = useMemo(() => countSyllabus(rows.map((row) => row.status)), [rows]);
  const groups = useMemo(
    () => groupBySection(rows.filter((row) => matchesFilter(row.status, filter))),
    [rows, filter],
  );

  const map = useMutation({
    mutationFn: () => ipc.syllabus.map(examPlanId),
    onSettled: () => queryClient.invalidateQueries({ queryKey: qk.syllabus.one(examPlanId) }),
  });
  const running = map.isPending || view.running;
  useEffect(() => {
    if (!running) {
      setProgress(null);
      return;
    }
    let live = true;
    const stop = ipc.syllabus.onProgress(examPlanId, (next) => {
      if (live) setProgress(next);
    });
    return () => {
      live = false;
      void stop.then((unlisten) => unlisten());
    };
  }, [examPlanId, running]);

  const mapped = view.mapped_at != null;
  const filters: { id: SyllabusFilter; count: number }[] = [
    { id: "all", count: counts.total },
    { id: "open", count: counts.open },
    { id: "gap", count: counts.gap },
  ];

  return (
    <div
      ref={scrollRef}
      onScroll={(event) => {
        position.current = event.currentTarget.scrollTop;
        const saved = remembered.get(examPlanId);
        if (saved) saved.scrollTop = position.current;
      }}
      className="min-h-0 flex-1 overflow-y-auto px-4 pb-10 pt-3 sm:px-7"
    >
      <div className="mx-auto w-full max-w-[860px] space-y-5">
        {mapped && (
          <div className="ca-stats !mt-1">
            <Stat value={counts.covered} of={counts.total} label={t("syllabus.stats.covered")} />
            <Stat value={counts.mastered} label={t("syllabus.stats.mastered")} />
            <Stat value={counts.gap} label={t("syllabus.stats.gap")} />
          </div>
        )}

        {running ? (
          <div role="status" className="space-y-2">
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm text-[var(--text-normal)]">
                {progress
                  ? t("syllabus.mapping", { done: progress.done, total: progress.total })
                  : t("syllabus.mappingStart")}
              </p>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="ca-touch-44"
                onClick={() => void ipc.syllabus.cancelMap(examPlanId)}
              >
                {t("syllabus.stop")}
              </Button>
            </div>
            <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--border-subtle)]">
              <div
                className="ca-fill-ink h-full rounded-full transition-[width] duration-300 ease-out"
                style={{ width: `${progress && progress.total > 0 ? (progress.done / progress.total) * 100 : 4}%` }}
              />
            </div>
          </div>
        ) : !analyzed ? (
          <Notice text={t("syllabus.noConcepts")}>
            <Button
              type="button"
              variant="primary"
              size="sm"
              className="ca-touch-44"
              onClick={() => unanalyzed[0] && onOpenKnowledge(unanalyzed[0].id)}
            >
              {t("syllabus.goAnalyze")}
            </Button>
          </Notice>
        ) : view.to_map > 0 ? (
          <Notice text={t(mapped ? "syllabus.remapHint" : "syllabus.mapHint", { count: view.to_map })}>
            <Button
              type="button"
              variant={mapped ? "outline" : "primary"}
              size="sm"
              className="ca-touch-44"
              onClick={() => map.mutate()}
            >
              {t(mapped ? "syllabus.remap" : "syllabus.map")}
            </Button>
          </Notice>
        ) : null}
        {analyzed && !running && unanalyzed.length > 0 && (
          <Notice
            text={t("syllabus.someUnanalyzed", {
              courses: unanalyzed.map((course) => `「${course.name}」`).join(t("common.listSep")),
            })}
          >
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="ca-touch-44"
              onClick={() => onOpenKnowledge(unanalyzed[0].id)}
            >
              {t("syllabus.goAnalyze")}
            </Button>
          </Notice>
        )}
        {map.isError && !running && !isAppError(map.error, "cancelled") && <ErrorNote error={map.error} onRetry={() => map.mutate()} />}
        {mastery.error != null && <ErrorNote error={mastery.error} onRetry={mastery.retry} />}

        {mapped && (
          <div role="group" aria-label={t("syllabus.filterLabel")} className="ca-kn-view">
            {filters.map((one) => (
              <button
                key={one.id}
                type="button"
                aria-pressed={filter === one.id}
                onClick={() => setFilter(one.id)}
              >
                {t(`syllabus.filters.${one.id}`)} <span className="tabular-nums">{one.count}</span>
              </button>
            ))}
          </div>
        )}

        {groups.length === 0 ? (
          <p className="py-8 text-center text-sm text-[var(--text-muted)]">
            {t(filter === "gap" ? "syllabus.noGap" : "syllabus.noOpen")}
          </p>
        ) : (
          groups.map((group, index) => (
            <section key={`${index}-${group.section}`}>
              {group.section && <h2 className="ca-kn-topic mb-1">{group.section}</h2>}
              <ul className="ca-syllabus-list">
                {group.items.map((row) => (
                  <SyllabusRow
                    key={row.id}
                    entry={row}
                    status={row.status}
                    // 一条都没对过时不用每行都写「还没对照」：上面那句已经说了。
                    quiet={!mapped}
                    masteryById={masteryById}
                    courses={many ? view.courses : []}
                    expanded={expanded === row.id}
                    onToggle={() => {
                      setEditing(null);
                      setExpanded((now) => (now === row.id ? null : row.id));
                    }}
                    onEdit={analyzed ? () => setEditing(row.id) : undefined}
                    editor={
                      editing === row.id ? (
                        <SyllabusMatchEditor
                          examPlanId={examPlanId}
                          courses={view.courses}
                          entry={row}
                          onDone={() => setEditing(null)}
                        />
                      ) : null
                    }
                    onJump={(courseId, videoId, ms) => {
                      onLeave();
                      onJump(courseId, videoId, ms);
                    }}
                    onOpenConcept={(concept) => {
                      onLeave();
                      onOpenConcept(concept);
                    }}
                    onAsk={() => {
                      onLeave();
                      const where = [about, row.section].filter(Boolean).join(" · ");
                      useInlineAsk
                        .getState()
                        .askAbout(where ? `${where}：${row.text}` : row.text, null, undefined, {
                          template: "syllabus",
                        });
                    }}
                    finder={
                      <BilibiliFinder
                        // 带上课程名（考几门课的带考试名），免得搜「极限」出来一堆极限运动。
                        query={`${about} ${row.topic}`.trim()}
                        courses={view.courses}
                        initialCourseId={likelyCourse(view.items, row, view.courses)}
                        onOpen={(courseId, videoId, ms) => {
                          onLeave();
                          onJump(courseId, videoId, ms);
                        }}
                      />
                    }
                  />
                ))}
              </ul>
            </section>
          ))
        )}
      </div>
    </div>
  );
}

function Stat({ value, of, label }: { value: number; of?: number; label: string }) {
  return (
    <div className="ca-stat">
      <span className="v">
        {value}
        {of != null && <small>/ {of}</small>}
      </span>
      <span className="k">{label}</span>
    </div>
  );
}

/** 一条安静的纸条：左边一句话，右边一个钮；窄了钮换到下一行。 */
function Notice({ text, children }: { text: string; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2 rounded-lg border border-[var(--border-subtle)] px-4 py-3">
      <p className="min-w-[14em] flex-1 text-sm leading-6 text-[var(--text-normal)]">{text}</p>
      {children}
    </div>
  );
}

function SyllabusRow({
  entry,
  status,
  quiet,
  masteryById,
  courses,
  expanded,
  onToggle,
  onEdit,
  editor,
  onJump,
  onOpenConcept,
  onAsk,
  finder,
}: {
  entry: SyllabusEntry;
  status: SyllabusStatus;
  quiet: boolean;
  masteryById: ReadonlyMap<string, ConceptMastery>;
  /** 考几门课时给：知识点、出处旁边写是哪门课的。 */
  courses: { id: string; name: string }[];
  expanded: boolean;
  onToggle: () => void;
  /** 改对上的知识点；课程还没有知识点时不给。 */
  onEdit?: () => void;
  /** 正在改：换掉原来列的知识点。 */
  editor: ReactNode;
  onJump: (courseId: string, videoId: string, startMs: number) => void;
  onOpenConcept: (concept: SyllabusConcept) => void;
  onAsk: () => void;
  /** 课里没讲的，点了「在 B 站找」摆在下面的几个视频。 */
  finder: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const detailId = `syllabus-detail-${entry.id}`;
  const [finding, setFinding] = useState(false);
  const facts = (concept: SyllabusConcept) =>
    evidenceRows(bestRecord(concept, masteryById), t, i18n.language)
      .map((row) => `${row.label} ${row.value}`)
      .join(" · ") || t("syllabus.noEvidence");
  /** 在哪几门课里；只考一门课时是空的。 */
  const where = (...ids: string[]) =>
    courses
      .filter((course) => ids.includes(course.id))
      .map((course) => course.name)
      .join(t("common.listSep"));
  // 整份都还没对照：没什么可展开。
  const inert = quiet && status === "unmapped";
  const hover =
    entry.state === "concepts"
      ? entry.concepts
          .map((concept) => `${concept.name}：${facts(concept)}`)
          .join("\n")
      : undefined;
  const line = (
    <>
      <span className="ca-syllabus-text">
        {entry.text}
        {entry.level && !entry.level_in_text && <span className="ca-syllabus-level">{t(`syllabus.levels.${entry.level}`)}</span>}
      </span>
      {!quiet && (
        <span
          className={`ca-syllabus-status ${status === "gap" ? "text-[var(--status-warn)]" : "text-[var(--text-muted)]"}`}
          title={hover}
        >
          {t(`syllabus.status.${status}`)}
        </span>
      )}
    </>
  );

  return (
    <li data-expanded={expanded || undefined}>
      {inert ? (
        <div className="ca-syllabus-row">{line}</div>
      ) : (
        <button
          type="button"
          className="ca-syllabus-row"
          aria-expanded={expanded}
          aria-controls={detailId}
          onClick={onToggle}
        >
          {line}
          <ChevronDown
            aria-hidden="true"
            className={`h-4 w-4 flex-none text-[var(--text-faint)] transition-transform ${expanded ? "rotate-180" : ""}`}
          />
        </button>
      )}
      {expanded && !inert && (
        <div id={detailId} role="region" aria-label={entry.text} className="ca-syllabus-detail">
          {editor}
          {!editor && status === "unmapped" && (
            <p className="text-xs leading-5 text-[var(--text-muted)]">
              {t(entry.state === "lost" ? "syllabus.lostHint" : "syllabus.pendingHint")}
            </p>
          )}
          {!editor && entry.state === "concepts" && (
            <>
              <ul className="space-y-3">
                {entry.concepts.map((concept) => (
                  <li key={concept.id}>
                    <div className="flex flex-wrap items-baseline gap-x-3">
                      <button
                        type="button"
                        title={concept.name}
                        className="ca-kn-chip"
                        onClick={() => onOpenConcept(concept)}
                      >
                        <span className="truncate">{concept.name}</span>
                      </button>
                      <span className="min-w-0 text-xs leading-5 text-[var(--text-muted)]">
                        {where(concept.course_id, ...concept.twins.map((twin) => twin.course_id))}
                      </span>
                    </div>
                    <EvidenceRows
                      rows={evidenceRows(bestRecord(concept, masteryById), t, i18n.language)}
                      none={t("syllabus.noEvidence")}
                    />
                  </li>
                ))}
              </ul>
              {entry.partial && (
                <p className="mt-2 text-xs leading-5 text-[var(--text-muted)]">{t("syllabus.partial")}</p>
              )}
            </>
          )}
          {!editor && entry.state === "mentioned" && (
            <>
              <p className="text-xs leading-5 text-[var(--text-muted)]">{t("syllabus.mentionedHint")}</p>
              <ul className="mt-1">
                {entry.hits.map((hit) => (
                  <li key={`${hit.video_id}-${hit.start_ms}`}>
                    <button
                      type="button"
                      onClick={() => onJump(hit.course_id, hit.video_id, hit.start_ms)}
                      className="ca-syllabus-hit"
                    >
                      <span title={displayTitle(hit.video_title)} className="min-w-0 truncate">
                        {[where(hit.course_id), displayTitle(hit.video_title)].filter(Boolean).join(" · ")}
                      </span>
                      <span className="flex-none font-[family-name:var(--font-mono)] text-[var(--accent-text)]">
                        {formatMs(hit.start_ms)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {!editor && entry.state === "gap" && (
            <>
              <p className="text-xs leading-5 text-[var(--text-muted)]">{t("syllabus.gapHint")}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button type="button" variant="outline" size="sm" className="ca-touch-44" onClick={onAsk}>
                  {t("syllabus.askAssistant")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="ca-touch-44"
                  aria-expanded={finding}
                  onClick={() => setFinding((now) => !now)}
                >
                  {t("syllabus.searchBilibili")}
                </Button>
              </div>
              {finding && finder}
            </>
          )}
          {!editor && onEdit && (
            <p className="mt-2 flex flex-wrap items-center gap-x-2 text-xs leading-5 text-[var(--text-faint)]">
              {entry.manual && <span>{t("syllabus.match.byHand")}</span>}
              <button type="button" onClick={onEdit} className="ca-syllabus-edit-link">
                {t("syllabus.match.edit")}
              </button>
            </p>
          )}
        </div>
      )}
    </li>
  );
}
