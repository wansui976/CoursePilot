import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { Button } from "@/ui/button";
import { Switch } from "@/ui/switch";
import { ipc, type AssistantMemory } from "@/lib/ipc";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { humanizeError } from "@/lib/errors";
import { formatDay, formatRelativeTime } from "@/lib/time";
import { localDay } from "@/lib/studyStats";
import {
  FIELD,
  Group,
  GroupError,
  GroupLoading,
  Row,
  SavedBadge,
  Select,
  StackRow,
} from "@/features/settings/primitives";

/** 与后端 commands/assistant_memory.rs 一致：一条是一句话。 */
const CONTENT_MAX = 200;

/** courseId 为 null 是所有课程，expiresOn 为空是一直有效。 */
type Draft = { id: string | null; content: string; courseId: string | null; expiresOn: string };

/**
 * 所有课程的排在前面，再按课程库里的顺序一门一门排；课程不在本机的排后面，过期的排最后。
 * 同一组里按记下的先后。
 * 后端给的已经是按记下的先后，这里的排序是稳定的。
 */
function orderMemories(memories: AssistantMemory[], courseIds: string[]): AssistantMemory[] {
  const rank = (memory: AssistantMemory) => {
    if (memory.expired) return courseIds.length + 1;
    if (!memory.courseId) return -1;
    const index = courseIds.indexOf(memory.courseId);
    return index < 0 ? courseIds.length : index;
  };
  return [...memories].sort((a, b) => rank(a) - rank(b));
}

/**
 * 设置 → AI 助手 → 助手记忆：助手跨对话记住的、关于用户本人的事（学习目标、考试时间、
 * 基础、喜欢的讲法）。助手提「记住……」的确认卡，点了才会出现在这里；也能自己写、改、删。
 * 一条可以只用在一门课上，只在问这门课时带给模型；也可以只记到某一天，过了就不带、留着能续。
 * 会同步到其它设备。
 */
export function MemorySection() {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: qk.assistantMemories(),
    queryFn: () => ipc.assistant.memories.list(),
  });
  const courses = useQuery(queries.courses()).data;
  const courseIds = useMemo(() => (courses ?? []).map((course) => course.id), [courses]);
  const memories = useMemo(
    () => orderMemories(query.data?.memories ?? [], courseIds),
    [query.data?.memories, courseIds],
  );
  const enabled = query.data?.enabled ?? true;
  const max = query.data?.max ?? 40;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ text: string; error: boolean }>({ text: "", error: false });

  const refresh = () => queryClient.invalidateQueries({ queryKey: qk.assistantMemories() });

  async function save() {
    if (!draft || saving) return;
    setSaving(true);
    try {
      await ipc.assistant.memories.save({
        id: draft.id,
        content: draft.content,
        origin: "user",
        courseId: draft.courseId,
        expiresOn: draft.expiresOn || null,
      });
      await refresh();
      setDraft(null);
      setStatus({ text: t("settings.memory.saved"), error: false });
    } catch (error) {
      setStatus({ text: humanizeError(error), error: true });
    } finally {
      setSaving(false);
    }
  }

  async function remove(memory: AssistantMemory) {
    const confirmed = await confirmDialog(t("settings.memory.deleteConfirm", { content: memory.content }), {
      title: t("settings.memory.deleteTitle"),
      kind: "warning",
      okLabel: t("settings.memory.delete"),
      cancelLabel: t("settings.memory.cancel"),
    }).catch(() => false);
    if (!confirmed) return;
    try {
      await ipc.assistant.memories.remove(memory.id);
      await refresh();
      if (draft?.id === memory.id) setDraft(null);
      setStatus({ text: t("settings.memory.deleted"), error: false });
    } catch (error) {
      setStatus({ text: humanizeError(error), error: true });
    }
  }

  async function toggle(next: boolean) {
    try {
      await ipc.assistant.memories.setEnabled(next);
      await refresh();
    } catch (error) {
      setStatus({ text: humanizeError(error), error: true });
    }
  }

  const contentId = "assistant-memory-content";
  const scopeId = "assistant-memory-scope";
  const untilId = "assistant-memory-until";
  // 改一条挂在课程库里没有的课上的记忆时（还没同步过来、在回收站），那门课也得是一个选项，
  // 不然一保存就悄悄改成了别的范围。
  const draftCourseMissing =
    draft?.courseId != null && !(courses ?? []).some((course) => course.id === draft.courseId);
  const editing = draft?.id ? query.data?.memories.find((memory) => memory.id === draft.id) : undefined;
  const scopeLabel = (memory: AssistantMemory) =>
    memory.courseName
      ? t("settings.memory.scopeCourse", { name: memory.courseName })
      : t("settings.memory.scopeMissing");
  const form = draft && (
    <StackRow key="form">
      <form
        aria-label={draft.id ? t("settings.memory.editTitle") : t("settings.memory.newTitle")}
        className="flex flex-col gap-2.5"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label htmlFor={contentId} className="text-xs font-medium text-[var(--text-muted)]">
          {t("settings.memory.content")}
        </label>
        <textarea
          id={contentId}
          className={`${FIELD} min-h-[72px] resize-y`}
          value={draft.content}
          maxLength={CONTENT_MAX}
          autoFocus
          placeholder={t("settings.memory.placeholder")}
          onChange={(event) => setDraft({ ...draft, content: event.target.value })}
        />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <label htmlFor={scopeId} className="text-xs font-medium text-[var(--text-muted)]">
            {t("settings.memory.scope")}
          </label>
          <Select
            id={scopeId}
            className="min-w-[12rem] flex-1"
            value={draft.courseId ?? ""}
            onChange={(event) => setDraft({ ...draft, courseId: event.target.value || null })}
          >
            <option value="">{t("settings.memory.scopeAll")}</option>
            {draftCourseMissing && draft.courseId && (
              <option value={draft.courseId}>
                {editing?.courseName ?? t("settings.memory.scopeMissing")}
              </option>
            )}
            {(courses ?? []).map((course) => (
              <option key={course.id} value={course.id}>
                {course.name}
              </option>
            ))}
          </Select>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <label htmlFor={untilId} className="text-xs font-medium text-[var(--text-muted)]">
            {t("settings.memory.until")}
          </label>
          <input
            id={untilId}
            type="date"
            // 过期的那条改字时不逼着换日子：下限只在日子动过之后才由后端拦。
            min={editing?.expired ? undefined : localDay(new Date())}
            className={`${FIELD} w-auto! min-w-[10rem] font-[family-name:var(--font-mono)]`}
            value={draft.expiresOn}
            onChange={(event) => setDraft({ ...draft, expiresOn: event.target.value })}
          />
          {draft.expiresOn ? (
            <Button type="button" size="sm" variant="ghost" onClick={() => setDraft({ ...draft, expiresOn: "" })}>
              {t("settings.memory.untilClear")}
            </Button>
          ) : (
            <span className="text-xs text-[var(--text-faint)]">{t("settings.memory.untilEmpty")}</span>
          )}
        </div>
        <div className="flex items-center justify-end gap-2">
          <span className="mr-auto text-xs tabular-nums text-[var(--text-faint)]">
            {[...draft.content].length} / {CONTENT_MAX}
          </span>
          <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(null)}>
            {t("settings.memory.cancel")}
          </Button>
          <Button type="submit" size="sm" variant="primary" disabled={saving || !draft.content.trim()}>
            {t("settings.memory.save")}
          </Button>
        </div>
      </form>
    </StackRow>
  );

  if (!query.data) {
    return (
      <Group header={t("settings.memory.title")}>
        {query.isError ? (
          <GroupError error={query.error} onRetry={() => void query.refetch()} />
        ) : (
          <GroupLoading />
        )}
      </Group>
    );
  }

  return (
    <Group
      header={t("settings.memory.title")}
      hint={t("settings.memory.hint")}
      footnote={<SavedBadge text={status.text} isError={status.error} />}
    >
      <Row label={t("settings.memory.enable")} htmlFor="assistant-memory-enabled" layout="inline">
        <Switch
          id="assistant-memory-enabled"
          checked={enabled}
          aria-label={t("settings.memory.enable")}
          onCheckedChange={(next) => void toggle(next)}
        />
      </Row>
      {memories.length === 0 && !draft && (
        <StackRow>
          <p className="text-xs leading-relaxed text-[var(--text-muted)]">{t("settings.memory.empty")}</p>
        </StackRow>
      )}
      {memories.map((memory) =>
        draft?.id === memory.id ? (
          form
        ) : (
          <div key={memory.id} className="flex items-start gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <p
                className={`text-sm leading-relaxed ${
                  memory.expired ? "text-[var(--text-faint)]" : "text-[var(--text-normal)]"
                }`}
              >
                {memory.content}
              </p>
              <p className="mt-0.5 text-xs text-[var(--text-faint)]">
                {memory.expiresOn != null && (
                  <span className="text-[var(--text-muted)]">
                    {t(memory.expired ? "settings.memory.expired" : "settings.memory.untilDay", {
                      day: formatDay(memory.expiresOn, Date.now(), i18n.language),
                    })}
                    {" · "}
                  </span>
                )}
                {memory.courseId != null && (
                  <span className="text-[var(--text-muted)]">{scopeLabel(memory)} · </span>
                )}
                {t(memory.origin === "assistant" ? "settings.memory.byAssistant" : "settings.memory.byUser", {
                  time: formatRelativeTime(memory.updatedAt, Date.now(), i18n.language),
                })}
              </p>
            </div>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t("settings.memory.editNamed", { content: memory.content })}
              title={t("settings.memory.edit")}
              onClick={() => {
                setStatus({ text: "", error: false });
                setDraft({
                  id: memory.id,
                  content: memory.content,
                  courseId: memory.courseId ?? null,
                  expiresOn: memory.expiresOn ?? "",
                });
              }}
              className="ca-touch-44 h-7 w-7 flex-none text-[var(--text-muted)]"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t("settings.memory.deleteNamed", { content: memory.content })}
              title={t("settings.memory.delete")}
              onClick={() => void remove(memory)}
              className="ca-touch-44 h-7 w-7 flex-none text-[var(--text-muted)]"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        ),
      )}
      {draft && !draft.id && form}
      {!draft && (
        <StackRow>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={memories.length >= max}
              onClick={() => {
                setStatus({ text: "", error: false });
                setDraft({ id: null, content: "", courseId: null, expiresOn: "" });
              }}
            >
              <Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              {t("settings.memory.new")}
            </Button>
            {memories.length > 0 && (
              <span className="text-xs tabular-nums text-[var(--text-faint)]">
                {t("settings.memory.count", { count: memories.length, max })}
              </span>
            )}
          </div>
        </StackRow>
      )}
    </Group>
  );
}
