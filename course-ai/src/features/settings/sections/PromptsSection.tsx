import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { RotateCcw } from "lucide-react";
import { ipc, type AiPromptTemplate } from "@/lib/ipc";
import { Button } from "@/ui/button";
import { FIELD, Group, SavedBadge } from "@/features/settings/primitives";
import { humanizeError } from "@/lib/errors";

/** 自定义提示词在整个提示词映射里的存储键（JSON 对象：任务 id -> 整段任务说明）。 */
const KEY = "ai_prompt_overrides";

const ITEM_LABELS: Record<string, string> = {
  chapters: "settings.prompts.items.chapters",
  summary: "settings.prompts.items.summary",
  notes: "settings.prompts.items.notes",
  mindmap: "settings.prompts.items.mindmap",
  highlights: "settings.prompts.items.highlights",
  quiz_recall: "settings.prompts.items.quizRecall",
  quiz_apply: "settings.prompts.items.quizApply",
  quiz_correct: "settings.prompts.items.quizCorrect",
  quiz_contrast: "settings.prompts.items.quizContrast",
  quiz_reason: "settings.prompts.items.quizReason",
};

/** 这些任务的产物是 JSON，提示词里必须保留输出格式，否则无法解析。 */
const JSON_PROMPTS = new Set([
  "chapters",
  "highlights",
  "quiz_recall",
  "quiz_apply",
  "quiz_correct",
  "quiz_contrast",
  "quiz_reason",
]);

function parseOverrides(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>)
        .filter(([, value]) => typeof value === "string" && value.trim() !== "")
        .map(([key, value]) => [key, value as string]),
    );
  } catch {
    // 存坏了当没改：生成时后端也是这么处理的，界面不能因此打不开。
    return {};
  }
}

/** 只保存真正改过的项；与默认相同的、空白的一律不写，恢复默认就是把它删掉。 */
function overridesFromDrafts(
  drafts: Record<string, string>,
  templates: AiPromptTemplate[],
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const template of templates) {
    const value = drafts[template.id] ?? template.default_prompt;
    if (value.trim() && value.trim() !== template.default_prompt.trim()) {
      next[template.id] = value;
    }
  }
  return next;
}

/**
 * 设置 → AI 提示词：章节、概览、笔记、脑图、精华和四种出题风格的提示词都能改。
 *
 * 只影响之后新生成的内容；已生成的产物不会跟着变。任务说明留空会回退到内置文案，
 * 所以「恢复默认」只需从映射里删掉这一项。
 */
export function PromptsSection() {
  const { t } = useTranslation();
  const [templates, setTemplates] = useState<AiPromptTemplate[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadToken, setReloadToken] = useState(0);
  const [status, setStatus] = useState<{ text: string; error: boolean }>({
    text: "",
    error: false,
  });
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const templatesRef = useRef(templates);
  templatesRef.current = templates;
  // 整页只用一个设置键：保存期间又改了别的提示词时，等当前这次写完再写最新的一版，
  // 否则先发后到的旧内容会把新内容盖掉。
  const savingRef = useRef(false);
  const pendingRef = useRef(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadError("");
    void (async () => {
      try {
        const [list, raw] = await Promise.all([
          ipc.ai.promptTemplates(),
          ipc.settings.get(KEY),
        ]);
        if (!alive) return;
        const overrides = parseOverrides(raw);
        const next: Record<string, string> = {};
        for (const template of list) {
          next[template.id] = overrides[template.id] ?? template.default_prompt;
        }
        setTemplates(list);
        setDrafts(next);
        setStatus({ text: "", error: false });
        setLoading(false);
      } catch (error) {
        if (!alive) return;
        setLoading(false);
        setLoadError(humanizeError(error));
      }
    })();
    return () => {
      alive = false;
    };
  }, [reloadToken]);

  async function persist() {
    if (savingRef.current) {
      pendingRef.current = true;
      return;
    }
    savingRef.current = true;
    try {
      const payload = overridesFromDrafts(draftsRef.current, templatesRef.current);
      await ipc.settings.set(KEY, JSON.stringify(payload));
      setStatus({ text: t("settings.prompts.saved"), error: false });
    } catch (error) {
      setStatus({ text: humanizeError(error), error: true });
    } finally {
      savingRef.current = false;
      if (pendingRef.current) {
        pendingRef.current = false;
        void persist();
      }
    }
  }

  function update(id: string, value: string) {
    const next = { ...draftsRef.current, [id]: value };
    draftsRef.current = next;
    setDrafts(next);
  }

  function reset(template: AiPromptTemplate) {
    update(template.id, template.default_prompt);
    void persist();
  }

  return (
    <Group
      header={t("settings.prompts.groupTitle")}
      hint={t("settings.prompts.hint")}
      footnote={<SavedBadge text={status.text} isError={status.error} />}
    >
      {loading && (
        <p role="status" className="px-4 py-3 text-xs leading-relaxed text-[var(--text-muted)]">
          {t("settings.prompts.loading")}
        </p>
      )}
      {loadError && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 px-4 py-3 text-xs leading-relaxed text-[var(--status-err)]"
        >
          <span className="min-w-0 flex-1">
            {t("settings.prompts.loadError", { error: loadError })}
          </span>
          <Button size="sm" variant="outline" onClick={() => setReloadToken((n) => n + 1)}>
            {t("llmSettings.retry")}
          </Button>
        </div>
      )}
      {!loading &&
        !loadError &&
        templates.map((template) => {
          const value = drafts[template.id] ?? template.default_prompt;
          const customized = value.trim() !== template.default_prompt.trim();
          const label = t(ITEM_LABELS[template.id] ?? template.id);
          return (
            <div key={template.id} className="px-4 py-3.5">
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <label
                    htmlFor={`ai-prompt-${template.id}`}
                    className="text-sm font-medium tracking-[-0.01em] text-[var(--text-strong)]"
                  >
                    {label}
                  </label>
                  {customized && (
                    // 改过的标记用中性底：强调色只留给主操作（设计系统「一种操作色」）。
                    <span className="rounded-[var(--r-xs)] bg-[var(--surface-card-active)] px-1.5 py-0.5 text-[length:var(--fs-2xs)] font-medium text-[var(--text-muted)]">
                      {t("settings.prompts.customized")}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => reset(template)}
                  disabled={!customized}
                  className="ca-touch-44 inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[var(--text-muted)] transition hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-strong)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <RotateCcw aria-hidden="true" className="h-3 w-3" />
                  {t("settings.prompts.reset")}
                </button>
              </div>
              <textarea
                id={`ai-prompt-${template.id}`}
                aria-label={label}
                // 提示词是成段的中文说明，用界面字体读；等宽字体排中文又宽又散。
                className={`${FIELD} min-h-[104px] resize-y font-[family-name:var(--font-app)] text-[length:var(--fs-sm)] leading-relaxed`}
                value={value}
                spellCheck={false}
                onChange={(event) => update(template.id, event.target.value)}
                onBlur={() => void persist()}
              />
              {JSON_PROMPTS.has(template.id) && (
                <p className="mt-1.5 text-[length:var(--fs-2xs)] leading-relaxed text-[var(--text-faint)]">
                  {t("settings.prompts.jsonHint")}
                </p>
              )}
            </div>
          );
        })}
    </Group>
  );
}
