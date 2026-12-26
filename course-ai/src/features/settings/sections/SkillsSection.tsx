import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { Pencil, Plus, SquareSlash, Trash2 } from "lucide-react";
import { Button } from "@/ui/button";
import { ipc, type AssistantSkill } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { humanizeError } from "@/lib/errors";
import { FIELD, Group, GroupError, GroupLoading, SavedBadge, StackRow } from "@/features/settings/primitives";

/** 与后端 commands/assistant_skills.rs 一致：名字是「/」后面打的词，指令放得下一段要求。 */
const NAME_MAX = 16;
const INSTRUCTION_MAX = 2000;

/** 没有技能时给几个示例，点一下填进表单（不自动建：用户改完自己保存）。 */
const EXAMPLES = ["feynman", "quiz", "cram"] as const;

type Draft = { id: string | null; name: string; instruction: string };

/**
 * 设置 → 大模型 → 助手技能：用户自己定义的「名字 + 一段指令」。
 * 在助手里打「/名字」或在空状态点它，下一问就按这段指令回答。会同步到其它设备。
 */
export function SkillsSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const skillsQuery = useQuery({
    queryKey: qk.assistantSkills(),
    queryFn: () => ipc.assistant.skills.list(),
  });
  const skills = skillsQuery.data ?? [];
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ text: string; error: boolean }>({ text: "", error: false });

  function startNew(example?: (typeof EXAMPLES)[number]) {
    setStatus({ text: "", error: false });
    setDraft({
      id: null,
      name: example ? t(`settings.skills.examples.${example}.name`) : "",
      instruction: example ? t(`settings.skills.examples.${example}.instruction`) : "",
    });
  }

  function startEdit(skill: AssistantSkill) {
    setStatus({ text: "", error: false });
    setDraft({ id: skill.id, name: skill.name, instruction: skill.instruction });
  }

  async function save() {
    if (!draft || saving) return;
    setSaving(true);
    try {
      await ipc.assistant.skills.save(draft);
      await queryClient.invalidateQueries({ queryKey: qk.assistantSkills() });
      setDraft(null);
      setStatus({ text: t("settings.skills.saved"), error: false });
    } catch (error) {
      // 名字重了、太长这类：后端的原话就是给人看的。
      setStatus({ text: humanizeError(error), error: true });
    } finally {
      setSaving(false);
    }
  }

  async function remove(skill: AssistantSkill) {
    const confirmed = await confirmDialog(t("settings.skills.deleteConfirm", { name: skill.name }), {
      title: t("settings.skills.deleteTitle"),
      kind: "warning",
      okLabel: t("settings.skills.delete"),
      cancelLabel: t("settings.skills.cancel"),
    }).catch(() => false);
    if (!confirmed) return;
    try {
      await ipc.assistant.skills.remove(skill.id);
      await queryClient.invalidateQueries({ queryKey: qk.assistantSkills() });
      if (draft?.id === skill.id) setDraft(null);
      setStatus({ text: t("settings.skills.deleted"), error: false });
    } catch (error) {
      setStatus({ text: humanizeError(error), error: true });
    }
  }

  const nameId = "assistant-skill-name";
  const instructionId = "assistant-skill-instruction";
  const form = draft && (
    <StackRow key="form">
      <form
        aria-label={draft.id ? t("settings.skills.editTitle") : t("settings.skills.newTitle")}
        className="flex flex-col gap-2.5"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label htmlFor={nameId} className="text-xs font-medium text-[var(--text-muted)]">
          {t("settings.skills.name")}
        </label>
        <div className="flex items-center gap-1.5">
          <span aria-hidden="true" className="font-mono text-sm text-[var(--text-faint)]">/</span>
          <input
            id={nameId}
            className={FIELD}
            value={draft.name}
            maxLength={NAME_MAX}
            autoFocus
            placeholder={t("settings.skills.namePlaceholder")}
            onChange={(event) => setDraft({ ...draft, name: event.target.value.replace(/\s/g, "") })}
          />
        </div>
        <label htmlFor={instructionId} className="text-xs font-medium text-[var(--text-muted)]">
          {t("settings.skills.instruction")}
        </label>
        <textarea
          id={instructionId}
          className={`${FIELD} min-h-[112px] resize-y`}
          value={draft.instruction}
          maxLength={INSTRUCTION_MAX}
          placeholder={t("settings.skills.instructionPlaceholder")}
          onChange={(event) => setDraft({ ...draft, instruction: event.target.value })}
        />
        <div className="flex items-center justify-end gap-2">
          <span className="mr-auto font-mono text-xs tabular-nums text-[var(--text-faint)]">
            {draft.instruction.length} / {INSTRUCTION_MAX}
          </span>
          <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(null)}>
            {t("settings.skills.cancel")}
          </Button>
          <Button
            type="submit"
            size="sm"
            variant="primary"
            disabled={saving || !draft.name.trim() || !draft.instruction.trim()}
          >
            {t("settings.skills.save")}
          </Button>
        </div>
      </form>
    </StackRow>
  );

  if (!skillsQuery.data) {
    return (
      <Group header={t("settings.skills.title")}>
        {skillsQuery.isError ? (
          <GroupError error={skillsQuery.error} onRetry={() => void skillsQuery.refetch()} />
        ) : (
          <GroupLoading />
        )}
      </Group>
    );
  }

  return (
    <Group
      header={t("settings.skills.title")}
      hint={t("settings.skills.hint")}
      footnote={<SavedBadge text={status.text} isError={status.error} />}
    >
      {skills.map((skill) =>
        draft?.id === skill.id ? (
          form
        ) : (
          <div key={skill.id} className="flex items-start gap-3 px-4 py-3">
            <SquareSlash className="mt-0.5 h-4 w-4 flex-none text-[var(--text-faint)]" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-[var(--text-strong)]">{skill.name}</p>
              <p className="line-clamp-2 whitespace-pre-line text-xs leading-relaxed text-[var(--text-muted)]">
                {skill.instruction}
              </p>
            </div>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t("settings.skills.editNamed", { name: skill.name })}
              title={t("settings.skills.edit")}
              onClick={() => startEdit(skill)}
              className="ca-touch-44 h-7 w-7 flex-none text-[var(--text-muted)]"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t("settings.skills.deleteNamed", { name: skill.name })}
              title={t("settings.skills.delete")}
              onClick={() => void remove(skill)}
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
            <Button size="sm" variant="outline" onClick={() => startNew()}>
              <Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              {t("settings.skills.new")}
            </Button>
            {skills.length === 0 &&
              EXAMPLES.map((example) => (
                <Button key={example} size="sm" variant="ghost" onClick={() => startNew(example)}>
                  {t("settings.skills.fromExample", { name: t(`settings.skills.examples.${example}.name`) })}
                </Button>
              ))}
          </div>
        </StackRow>
      )}
    </Group>
  );
}
