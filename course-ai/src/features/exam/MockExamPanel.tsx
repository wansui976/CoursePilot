import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import { ipc, type ExamSpec, type ExamSummary } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { taskMeta } from "@/lib/backgroundTasks";
import { attemptLabel, formatPoints, historyPath } from "@/lib/mockExam";
import { formatRelativeTime } from "@/lib/time";
import { WritingPencil } from "@/features/assistant/WritingPencil";
import { Button } from "@/ui/button";
import { Modal } from "@/ui/dialog";
import { ErrorNote } from "@/ui/ErrorNote";
import { IconButton } from "@/ui/icon-button";
import { Menu, MenuItem, MenuSeparator } from "@/ui/menu";
import { Skeleton } from "@/ui/skeleton";
import { ExamSession } from "./ExamSession";
import { ExamSetupDialog } from "./ExamSetupDialog";

const createKey = (courseId: string) => ["mock-exam-create", courseId] as const;

const percent = (score: number, max: number) => (max > 0 ? Math.round((score / max) * 100) : 0);

/**
 * 课程知识页的「模拟考」：出卷、卷子列表、历次成绩走势。出卷在后台跑（React Query 的 mutation，
 * 后台任务列表里看得到、切走也照常出）；做题、批改、分析在整屏的 ExamSession 里。
 */
export function MockExamPanel({
  courseId,
  onJump,
  initialSpec,
  onInitialSpecUsed,
}: {
  courseId: string;
  onJump: (videoId: string, startMs: number) => void;
  /** 从考试倒计时「做一张模拟卷」带过来的出卷参数：打开就弹出卷对话框。 */
  initialSpec?: Partial<ExamSpec> | null;
  onInitialSpecUsed?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const listKey = qk.mockExams(courseId);
  const [setup, setSetup] = useState<Partial<ExamSpec> | null>(null);
  const [session, setSession] = useState<{ examId: string; retake: boolean } | null>(null);
  const [progress, setProgress] = useState<{ value: number; label: string } | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<ExamSummary | null>(null);
  const [deleting, setDeleting] = useState<ExamSummary | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!initialSpec) return;
    setSetup(initialSpec);
    onInitialSpecUsed?.();
  }, [initialSpec, onInitialSpecUsed]);

  const { data: exams, isLoading, error, refetch } = useQuery({
    queryKey: listKey,
    queryFn: () => ipc.mockExam.list(courseId),
  });
  const { data: history = [] } = useQuery({
    queryKey: [...listKey, "history"],
    queryFn: () => ipc.mockExam.history(courseId),
  });

  const key = createKey(courseId);
  const pendingHere = useMutationState({ filters: { mutationKey: key, exact: true, status: "pending" } }).length > 0;
  // 应用重开过、这一端没有对应的 mutation：问后端是不是还在出，在出就轮询到它出完。
  const { data: creatingInBackend } = useQuery({
    queryKey: [...listKey, "creating"],
    queryFn: () => ipc.mockExam.creating(courseId),
    enabled: !pendingHere,
    refetchInterval: (query) => (query.state.data ? 3000 : false),
  });
  const creating = pendingHere || Boolean(creatingInBackend);
  const wasCreating = useRef(false);
  useEffect(() => {
    if (wasCreating.current && !creating) void queryClient.invalidateQueries({ queryKey: listKey });
    wasCreating.current = creating;
  }, [creating, queryClient, listKey]);

  const create = useMutation<ExamSummary, unknown, ExamSpec>({
    mutationKey: key,
    meta: taskMeta("mock-exam", { courseId }),
    mutationFn: (spec) => {
      setProgress(null);
      return ipc.mockExam.create(courseId, spec, (value, label) => setProgress({ value, label }));
    },
    onSuccess: (exam) => {
      setAnnouncement(t("mockExam.created", { title: exam.title }));
      setSession({ examId: exam.id, retake: false });
    },
    onSettled: () => {
      setProgress(null);
      void queryClient.invalidateQueries({ queryKey: listKey });
    },
  });

  const rename = useMutation({
    mutationFn: (input: { examId: string; title: string }) => ipc.mockExam.rename(input.examId, input.title),
    onSuccess: () => {
      setRenaming(null);
      void queryClient.invalidateQueries({ queryKey: listKey });
    },
  });
  const remove = useMutation({
    mutationFn: (examId: string) => ipc.mockExam.remove(examId),
    onSuccess: () => {
      setDeleting(null);
      void queryClient.invalidateQueries({ queryKey: listKey });
    },
  });

  // 「⋯」菜单：点菜单和触发按钮以外的地方收起。
  useEffect(() => {
    if (!menuFor) return;
    const onPointerDown = (event: PointerEvent) => {
      if ((event.target as HTMLElement | null)?.closest("[data-exam-menu]")) return;
      setMenuFor(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [menuFor]);

  async function openFollowup(attemptId: string) {
    try {
      const spec = await ipc.mockExam.followupSpec(attemptId);
      setSetup(spec);
    } catch (err) {
      setAnnouncement(String(err));
    }
  }

  const graded = history.length;
  const best = history.reduce<number | null>((top, point) => {
    const rate = percent(point.score, point.max);
    return top === null || rate > top ? rate : top;
  }, null);
  const last = history[history.length - 1];

  return (
    <div className="ca-book">
      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>

      <div className="flex flex-wrap items-end justify-between gap-4">
        {graded > 0 ? (
          <div className="ca-stats !mt-0">
            <div className="ca-stat">
              <span className="v">{graded}</span>
              <span className="k">{t("mockExam.statTaken")}</span>
            </div>
            <div className="ca-stat">
              <span className="v">
                {best ?? 0}
                <small>%</small>
              </span>
              <span className="k">{t("mockExam.statBest")}</span>
            </div>
            {last && (
              <div className="ca-stat">
                <span className="v">
                  {percent(last.score, last.max)}
                  <small>%</small>
                </span>
                <span className="k">{t("mockExam.statLast")}</span>
              </div>
            )}
          </div>
        ) : (
          <p className="max-w-[34em] font-[family-name:var(--font-reading)] text-[15px] leading-7 text-[var(--text-normal)]">
            {t("mockExam.intro")}
          </p>
        )}
        <Button
          type="button"
          variant="primary"
          className="ca-touch-44"
          disabled={creating}
          onClick={() => setSetup({})}
        >
          <Plus className="h-4 w-4" />
          {t("mockExam.newExam")}
        </Button>
      </div>

      {history.length >= 2 && (
        <figure className="-mt-2">
          <svg
            viewBox="0 0 320 56"
            className="h-auto w-full max-w-[420px]"
            role="img"
            aria-label={t("mockExam.historyAria", { count: history.length })}
          >
            <line x1="4" x2="316" y1="28" y2="28" stroke="var(--border-faint)" strokeDasharray="2 3" />
            <path d={historyPath(history, 320, 56)} fill="none" stroke="var(--text-muted)" strokeWidth="1.5" strokeLinejoin="round" />
            {history.map((point, index) => (
              <circle
                key={point.attempt_id}
                cx={4 + (index * 312) / (history.length - 1)}
                cy={4 + (1 - (point.max > 0 ? point.score / point.max : 0)) * 48}
                r={index === history.length - 1 ? 3 : 2.2}
                fill={index === history.length - 1 ? "var(--text-strong)" : "var(--surface-app)"}
                stroke="var(--text-strong)"
                strokeWidth="1.2"
              >
                <title>{`${point.title} · ${formatPoints(point.score)} / ${formatPoints(point.max)}`}</title>
              </circle>
            ))}
          </svg>
          <figcaption className="text-[12px] text-[var(--text-muted)]">
            {t("mockExam.historyCaption", {
              first: percent(history[0].score, history[0].max),
              last: percent(history[history.length - 1].score, history[history.length - 1].max),
              count: history.length,
            })}
          </figcaption>
        </figure>
      )}

      {creating && (
        <div role="status" className="flex flex-wrap items-center gap-3 border-y border-[var(--border-faint)] py-3 text-[14px] text-[var(--text-normal)]">
          <WritingPencil />
          <span className="min-w-[14em] flex-1">
            {progress?.label || (pendingHere ? t("mockExam.creating") : t("mockExam.creatingElsewhere"))}
            {progress && progress.value > 0 && (
              <span className="ml-2 tabular-nums text-[var(--text-muted)]">{Math.round(progress.value * 100)}%</span>
            )}
          </span>
          <Button type="button" variant="ghost" size="sm" className="ca-touch-44" onClick={() => void ipc.mockExam.cancelCreate(courseId)}>
            {t("common.cancel")}
          </Button>
        </div>
      )}
      {create.error && !creating ? (
        <ErrorNote error={create.error} onRetry={create.variables ? () => create.mutate(create.variables!) : undefined} />
      ) : null}

      <section aria-labelledby="mock-exam-list">
        <div className="ca-section-head">
          <h3 id="mock-exam-list">{t("mockExam.papers")}</h3>
        </div>
        {isLoading && <Skeleton className="h-24 w-full" />}
        {error && <ErrorNote error={error} onRetry={() => void refetch()} />}
        {exams && exams.length === 0 && (
          <p className="text-sm text-[var(--text-muted)]">{t("mockExam.empty")}</p>
        )}
        {exams && exams.length > 0 && (
          <ul className="divide-y divide-[var(--border-faint)] border-b border-[var(--border-faint)]">
            {exams.map((exam) => (
              <li key={exam.id} className="relative flex items-center gap-3 py-3">
                <button
                  type="button"
                  className="ca-touch-44 min-w-0 flex-1 text-left"
                  onClick={() => setSession({ examId: exam.id, retake: false })}
                >
                  <span className="block truncate font-[family-name:var(--font-display)] text-[16px] font-medium text-[var(--text-strong)]">
                    {exam.title}
                  </span>
                  <span className="block truncate text-[12px] text-[var(--text-muted)]">
                    {t("mockExam.rowMeta", {
                      count: exam.item_count,
                      points: formatPoints(exam.total_points),
                      minutes: exam.duration_min,
                    })}
                    {" · "}
                    {formatRelativeTime(exam.created_at, Date.now(), i18n.language)}
                    {exam.attempts > 1 && ` · ${t("mockExam.attemptsCount", { count: exam.attempts })}`}
                  </span>
                </button>
                <span className="flex-none text-right">
                  <span className="block text-[14px] tabular-nums text-[var(--text-strong)]">
                    {attemptLabel(exam.latest, exam.total_points, t)}
                  </span>
                  {exam.best_score !== null && exam.attempts > 1 && (
                    <span className="block text-[12px] tabular-nums text-[var(--text-muted)]">
                      {t("mockExam.bestOf", { score: formatPoints(exam.best_score) })}
                    </span>
                  )}
                </span>
                <IconButton
                  ref={(node) => {
                    if (menuFor === exam.id && node) menuTriggerRef.current = node;
                  }}
                  type="button"
                  data-exam-menu
                  aria-label={t("mockExam.examActions", { title: exam.title })}
                  aria-haspopup="menu"
                  aria-expanded={menuFor === exam.id}
                  className="ca-touch-44 h-7 w-7 flex-none"
                  onClick={(event) => {
                    menuTriggerRef.current = event.currentTarget;
                    setMenuFor((id) => (id === exam.id ? null : exam.id));
                  }}
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </IconButton>
                {menuFor === exam.id && (
                  <Menu
                    aria-label={t("mockExam.examActions", { title: exam.title })}
                    data-exam-menu
                    className="absolute right-0 top-12 z-10 w-44"
                    onClose={() => setMenuFor(null)}
                    triggerRef={menuTriggerRef}
                  >
                    {exam.latest && exam.latest.status !== "in_progress" && (
                      <MenuItem
                        className="ca-touch-44 flex items-center gap-2"
                        onClick={() => {
                          setMenuFor(null);
                          setSession({ examId: exam.id, retake: true });
                        }}
                      >
                        <RotateCcw aria-hidden="true" className="h-4 w-4 flex-none" />
                        {t("mockExam.retake")}
                      </MenuItem>
                    )}
                    <MenuItem
                      className="ca-touch-44 flex items-center gap-2"
                      onClick={() => {
                        setMenuFor(null);
                        setRenaming(exam);
                      }}
                    >
                      <Pencil aria-hidden="true" className="h-4 w-4 flex-none" />
                      {t("mockExam.rename")}
                    </MenuItem>
                    <MenuSeparator />
                    <MenuItem
                      tone="danger"
                      className="ca-touch-44 flex items-center gap-2"
                      onClick={() => {
                        setMenuFor(null);
                        setDeleting(exam);
                      }}
                    >
                      <Trash2 aria-hidden="true" className="h-4 w-4 flex-none" />
                      {t("mockExam.delete")}
                    </MenuItem>
                  </Menu>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {setup && (
        <ExamSetupDialog
          courseId={courseId}
          initial={setup}
          busy={creating}
          onClose={() => setSetup(null)}
          onCreate={(spec) => {
            setSetup(null);
            setAnnouncement("");
            create.mutate(spec);
          }}
        />
      )}

      {session && (
        <ExamSession
          examId={session.examId}
          retake={session.retake}
          onClose={() => {
            setSession(null);
            void queryClient.invalidateQueries({ queryKey: listKey });
          }}
          onJump={onJump}
          onFollowup={(attemptId) => void openFollowup(attemptId)}
        />
      )}

      {renaming && (
        <RenameDialog
          exam={renaming}
          busy={rename.isPending}
          error={rename.error}
          onClose={() => setRenaming(null)}
          onSave={(title) => rename.mutate({ examId: renaming.id, title })}
        />
      )}

      {deleting && (
        <Modal
          open
          onOpenChange={(open) => !open && setDeleting(null)}
          locked={remove.isPending}
          role="alertdialog"
          tone="warning"
          title={t("mockExam.deleteTitle", { title: deleting.title })}
          description={t("mockExam.deleteHint")}
        >
          {remove.error ? <ErrorNote className="mt-3" error={remove.error} /> : null}
          <div className="mt-5 flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setDeleting(null)} disabled={remove.isPending}>
              {t("common.cancel")}
            </Button>
            <Button type="button" variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate(deleting.id)}>
              {t("mockExam.delete")}
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function RenameDialog({
  exam,
  busy,
  error,
  onClose,
  onSave,
}: {
  exam: ExamSummary;
  busy: boolean;
  error: unknown;
  onClose: () => void;
  onSave: (title: string) => void;
}) {
  const { t } = useTranslation();
  const [title, setTitle] = useState(exam.title);
  const trimmed = title.trim();
  return (
    <Modal open onOpenChange={(open) => !open && onClose()} locked={busy} title={t("mockExam.rename")}>
      <form
        className="mt-3 grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (trimmed && trimmed !== exam.title) onSave(trimmed);
          else onClose();
        }}
      >
        <input
          autoFocus
          aria-label={t("mockExam.fieldTitle")}
          maxLength={60}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm text-[var(--text-strong)] outline-none transition-colors hover:border-[var(--border-strong)] focus-visible:border-[var(--focus-ring)]"
        />
        {error ? <ErrorNote error={error} /> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !trimmed}>
            {t("common.save")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
