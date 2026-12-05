import { useDeferredValue, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ipc, type ExamItemKind, type ExamMix, type ExamPreview, type ExamSpec } from "@/lib/ipc";
import { queries } from "@/lib/queries";
import {
  DEFAULT_EXAM_SPEC,
  DURATION_CHOICES,
  EXAM_KINDS,
  formatPoints,
  kindPointsLabel,
  titleCarriesNumber,
} from "@/lib/mockExam";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { Modal } from "@/ui/dialog";
import { ErrorNote } from "@/ui/ErrorNote";
import { Skeleton } from "@/ui/skeleton";
import { Switch } from "@/ui/switch";

const FIELD =
  "w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm text-[var(--text-strong)] outline-none transition-colors hover:border-[var(--border-strong)] focus-visible:border-[var(--focus-ring)]";
const CHECKBOX = "h-[18px] w-[18px] flex-none cursor-pointer accent-[var(--text-strong)]";
const TEXT_ACTION =
  "ca-hit-expand relative text-[13px] text-[var(--text-muted)] transition-colors hover:text-[var(--text-strong)]";
const MIXES: readonly ExamMix[] = ["standard", "objective", "written"];

/** 分段选择（单选）：中性选中，不用主题色。 */
function Segmented<T extends string | number>({
  label,
  value,
  options,
  render,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly T[];
  render: (option: T) => string;
  onChange: (next: T) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="ca-exam-seg">
      {options.map((option) => (
        <button
          key={option}
          type="button"
          role="radio"
          aria-checked={option === value}
          className="ca-hit-expand relative"
          onClick={() => onChange(option)}
        >
          {render(option)}
        </button>
      ))}
    </div>
  );
}

function Field({ label, htmlFor, children }: { label: string; htmlFor?: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1.5">
      {htmlFor ? (
        <label htmlFor={htmlFor} className="text-sm text-[var(--text-strong)]">
          {label}
        </label>
      ) : (
        <span className="text-sm text-[var(--text-strong)]">{label}</span>
      )}
      {children}
    </div>
  );
}

/**
 * 出一张模拟卷：范围、时长、题型结构、多考薄弱处、AI 补题；右边（窄屏在下面）实时排出
 * 双向细目表——哪一讲出几道什么题、每题几分，和题库不够、要 AI 补的说明。预览不调模型。
 */
export function ExamSetupDialog({
  courseId,
  initial,
  busy = false,
  onClose,
  onCreate,
}: {
  courseId: string;
  initial?: Partial<ExamSpec>;
  busy?: boolean;
  onClose: () => void;
  onCreate: (spec: ExamSpec) => void;
}) {
  const { t } = useTranslation();
  const ids = { title: useId(), scope: useId() };
  const [spec, setSpec] = useState<ExamSpec>(() => ({ ...DEFAULT_EXAM_SPEC, ...initial }));
  const [scopeAll, setScopeAll] = useState(() => (initial?.video_ids?.length ?? 0) === 0);
  const { data: videos = [] } = useQuery(queries.videos(courseId));
  const lectures = useMemo(
    () => [...videos].sort((a, b) => a.order_index - b.order_index || a.created_at - b.created_at),
    [videos],
  );
  const durations = useMemo(
    () =>
      [...new Set<number>([...DURATION_CHOICES, spec.duration_min])].sort((a, b) => a - b),
    [spec.duration_min],
  );

  // 预览跟着表单走，但标题不影响细目表：不让每敲一个字就重算一次。
  const previewSpec = useDeferredValue(
    useMemo(() => ({ ...spec, title: "", video_ids: scopeAll ? [] : spec.video_ids }), [spec, scopeAll]),
  );
  const scopeEmpty = !scopeAll && spec.video_ids.length === 0;
  const preview = useQuery({
    queryKey: ["mock-exam-preview", courseId, previewSpec],
    queryFn: () => ipc.mockExam.preview(courseId, previewSpec),
    enabled: !scopeEmpty,
    placeholderData: keepPreviousData,
  });

  function patch(next: Partial<ExamSpec>) {
    setSpec((prev) => ({ ...prev, ...next }));
  }

  function toggleLecture(videoId: string) {
    setSpec((prev) => {
      const set = new Set(prev.video_ids);
      if (set.has(videoId)) set.delete(videoId);
      else set.add(videoId);
      // 保持课程顺序，后端按这个顺序排卷。
      return { ...prev, video_ids: lectures.filter((video) => set.has(video.id)).map((video) => video.id) };
    });
  }

  const canCreate = !busy && !scopeEmpty && preview.data !== undefined && !preview.data.empty && !preview.isFetching;

  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      title={initial?.followup_of ? t("mockExam.setupFollowupTitle") : t("mockExam.setupTitle")}
      description={initial?.followup_of ? t("mockExam.setupFollowupHint") : t("mockExam.setupHint")}
      size="xl"
    >
      <form
        className="mt-4 grid gap-6 @container md:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canCreate) return;
          onCreate({ ...spec, title: spec.title.trim(), video_ids: scopeAll ? [] : spec.video_ids });
        }}
      >
        <div className="grid content-start gap-4">
          <Field label={t("mockExam.fieldTitle")} htmlFor={ids.title}>
            <input
              id={ids.title}
              className={FIELD}
              value={spec.title}
              maxLength={60}
              placeholder={t("mockExam.titlePlaceholder")}
              onChange={(event) => patch({ title: event.target.value })}
            />
          </Field>

          <Field label={t("mockExam.fieldScope")}>
            <Segmented
              label={t("mockExam.fieldScope")}
              value={scopeAll ? "all" : "some"}
              options={["all", "some"] as const}
              render={(option) => (option === "all" ? t("mockExam.scopeAll") : t("mockExam.scopeSome"))}
              onChange={(option) => {
                setScopeAll(option === "all");
                if (option === "some" && spec.video_ids.length === 0)
                  patch({ video_ids: lectures.map((video) => video.id) });
              }}
            />
            {!scopeAll && (
              <div id={ids.scope} className="rounded-md border border-[var(--border-subtle)]">
                <div className="flex items-center gap-3 border-b border-[var(--border-faint)] px-3 py-1.5 text-[13px] text-[var(--text-muted)]">
                  <span className="flex-1 tabular-nums">
                    {t("mockExam.scopePicked", { count: spec.video_ids.length, total: lectures.length })}
                  </span>
                  <button type="button" className={TEXT_ACTION} onClick={() => patch({ video_ids: lectures.map((video) => video.id) })}>
                    {t("mockExam.pickAll")}
                  </button>
                  <button type="button" className={TEXT_ACTION} onClick={() => patch({ video_ids: [] })}>
                    {t("mockExam.pickNone")}
                  </button>
                </div>
                <ul className="max-h-48 overflow-y-auto py-1">
                  {lectures.map((video, index) => (
                    <li key={video.id}>
                      <label className="flex min-h-9 cursor-pointer items-center gap-2.5 px-3 py-1 text-sm hover:bg-[var(--surface-card-hover)]">
                        <input
                          type="checkbox"
                          className={CHECKBOX}
                          checked={spec.video_ids.includes(video.id)}
                          onChange={() => toggleLecture(video.id)}
                        />
                        <span className="w-6 flex-none text-right text-[12px] tabular-nums text-[var(--text-faint)]">{index + 1}</span>
                        <span className="min-w-0 flex-1 truncate text-[var(--text-normal)]" title={video.title}>
                          {video.title}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </Field>

          <Field label={t("mockExam.fieldDuration")}>
            <Segmented
              label={t("mockExam.fieldDuration")}
              value={spec.duration_min}
              options={durations}
              render={(minutes) => t("mockExam.minutes", { count: minutes })}
              onChange={(minutes) => patch({ duration_min: minutes })}
            />
          </Field>

          <Field label={t("mockExam.fieldMix")}>
            <Segmented
              label={t("mockExam.fieldMix")}
              value={spec.mix}
              options={MIXES}
              render={(mix) => t(`mockExam.mix.${mix}`)}
              onChange={(mix) => patch({ mix })}
            />
          </Field>

          <div className="grid gap-3 border-t border-[var(--border-faint)] pt-4">
            <SwitchRow
              label={t("mockExam.focusWeak")}
              hint={t("mockExam.focusWeakHint")}
              checked={spec.focus_weak}
              onChange={(focus_weak) => patch({ focus_weak })}
            />
            <SwitchRow
              label={t("mockExam.aiFill")}
              hint={t("mockExam.aiFillHint")}
              checked={spec.ai_fill}
              onChange={(ai_fill) => patch({ ai_fill })}
            />
          </div>
        </div>

        <section aria-label={t("mockExam.blueprint")} aria-busy={preview.isFetching} className="min-w-0">
          <h3 className="flex items-center gap-3 font-[family-name:var(--font-display)] text-[15px] font-semibold text-[var(--text-strong)]">
            <span className="flex-none">{t("mockExam.blueprint")}</span>
            <span aria-hidden="true" className="h-px flex-1 bg-[var(--border-subtle)]" />
          </h3>
          {scopeEmpty ? (
            <p className="mt-3 text-sm text-[var(--text-muted)]">{t("mockExam.scopeEmpty")}</p>
          ) : preview.error ? (
            <ErrorNote className="mt-3" error={preview.error} onRetry={() => void preview.refetch()} />
          ) : !preview.data ? (
            <Skeleton className="mt-3 h-40 w-full" />
          ) : (
            <Blueprint preview={preview.data} stale={preview.isPlaceholderData} duration={spec.duration_min} />
          )}
        </section>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-faint)] pt-4 md:col-span-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={!canCreate}>
            {t("mockExam.create")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function SwitchRow({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-start gap-3">
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="block text-sm text-[var(--text-strong)]">
          {label}
        </label>
        <p className="text-[12px] leading-5 text-[var(--text-muted)]">{hint}</p>
      </div>
      <Switch id={id} checked={checked} onCheckedChange={onChange} className="mt-0.5" />
    </div>
  );
}

/** 细目表：每讲一行、每种题型一列；综合题跨讲，单独写在表下面。 */
export function Blueprint({ preview, stale, duration }: { preview: ExamPreview; stale: boolean; duration: number }) {
  const { t } = useTranslation();
  const { plan } = preview;
  const kinds = EXAM_KINDS.filter((kind) => kind !== "synthesis" && (plan.counts[kind] ?? 0) > 0);
  const synthesis = plan.counts.synthesis ?? 0;
  const total = EXAM_KINDS.reduce((sum, kind) => sum + (plan.counts[kind] ?? 0), 0);
  const cell = (videoId: string, kind: ExamItemKind) =>
    plan.cells.find((entry) => entry.video_id === videoId && entry.kind === kind)?.count ?? 0;
  const rows = [...preview.lectures].sort((a, b) => a.index - b.index);

  return (
    <div className={cn("mt-3 transition-opacity", stale && "opacity-60")}>
      {preview.empty ? (
        <p className="text-sm text-[var(--text-muted)]">{t("mockExam.previewEmpty")}</p>
      ) : (
        <>
          <p className="text-[13px] text-[var(--text-normal)]">
            {t("mockExam.previewSummary", {
              count: total,
              points: formatPoints(plan.points.total),
              minutes: Math.max(1, Math.ceil(plan.minutes)),
              duration,
            })}
          </p>
          <div className="mt-2 max-h-[min(46dvh,22rem)] overflow-auto">
            <table className="ca-exam-blueprint">
              <thead>
                <tr>
                  <th scope="col">{t("mockExam.lecture")}</th>
                  {kinds.map((kind) => (
                    <th key={kind} scope="col" title={t(`mockExam.kinds.${kind}`)}>
                      {t(`mockExam.kindsShort.${kind}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((lecture) => (
                  <tr key={lecture.video_id}>
                    <th scope="row" className="font-normal text-[var(--text-normal)]" title={lecture.title}>
                      {!titleCarriesNumber(lecture.title) && (
                        <span className="tabular-nums text-[var(--text-faint)]">{lecture.index} </span>
                      )}
                      {lecture.title}
                      {lecture.topup && (
                        <span className="ml-1.5 rounded-[var(--r-xs)] border border-[var(--border-faint)] px-1 text-[11px] text-[var(--text-muted)]">
                          {t("mockExam.topupTag")}
                        </span>
                      )}
                    </th>
                    {kinds.map((kind) => {
                      const count = cell(lecture.video_id, kind);
                      return (
                        <td key={kind} data-empty={count === 0 ? "" : undefined}>
                          {count === 0 ? "·" : count}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td>{t("mockExam.pointsEach")}</td>
                  {kinds.map((kind) => (
                    <td key={kind}>{kindPointsLabel(plan, kind)}</td>
                  ))}
                </tr>
              </tfoot>
            </table>
          </div>
          {synthesis > 0 && (
            <p className="mt-2 text-[13px] text-[var(--text-normal)]">
              {t("mockExam.synthesisLine", { count: synthesis, points: kindPointsLabel(plan, "synthesis") })}
            </p>
          )}
        </>
      )}
      {preview.notes.length > 0 && (
        <ul className="mt-3 space-y-1 text-[13px] leading-5 text-[var(--text-muted)]">
          {preview.notes.map((note) => (
            <li key={note}>· {note}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
