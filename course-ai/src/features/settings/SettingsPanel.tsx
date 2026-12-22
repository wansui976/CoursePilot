import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight } from "lucide-react";
import { ViewHeader } from "@/ui/view-header";
import { Button } from "@/ui/button";
import { UnsavedGuardContext, type UnsavedEntry, type UnsavedRegistry } from "./unsavedGuard";
import { Modal } from "@/ui/dialog";
import { LlmSettingsPanel, type LlmSettingsActions } from "./LlmSettingsPanel";
import { McpGroup } from "./McpGroup";
import { AiUsageSection } from "./AiUsageSection";
import { AutoGenerateSection } from "./AutoGenerateSection";
import { useContainerWidth } from "@/lib/useContainerWidth";
import { CATEGORY_META, SETTINGS_CATEGORIES, SETTINGS_SECTIONS, type SettingsCategory } from "./categories";
import { isMobile } from "@/lib/platform";
import { useSettingsForm } from "./useSettingsForm";
import { AboutSection } from "./sections/AboutSection";
import { SemanticSection } from "./sections/SemanticSection";
import { RemoteSyncSection } from "./sections/RemoteSyncSection";
import { AppearanceSection } from "./sections/AppearanceSection";
import { AsrSection } from "./sections/AsrSection";
import { CoursewareSection } from "./sections/CoursewareSection";
import { PromptsSection } from "./sections/PromptsSection";
import { ObsidianSection } from "./sections/ObsidianSection";
import { ShortcutsSection } from "./sections/ShortcutsSection";
import { StorageSection } from "./sections/StorageSection";
import { NetworkSection } from "./sections/NetworkSection";
import { StudySection } from "./sections/StudySection";
import { SkillsSection } from "./sections/SkillsSection";
import { MemorySection } from "./sections/MemorySection";

type PendingSettingsExit =
  | { kind: "category"; category: SettingsCategory | null }
  | { kind: "close" }
  | { kind: "external"; continuation: () => void };

/**
 * 设置整页：宽屏左侧分类 + 右侧内容；窄屏「分类列表 → 进入某分类」下钻。
 *
 * 当前分类由宿主通过 `category` / `onCategoryChange` 受控（Home 接到 `/settings/$category`
 * 路由上）；不传时退回组件内部状态，便于单独渲染。`category` 为 null 表示没有进入具体分类：
 * 窄屏显示分类列表，宽屏显示第一个分类。
 *
 * 离开 LLM 分类时若有未保存修改，先弹确认；宿主的跨页动作通过 onRegisterExitRequest
 * 拿到同一道关卡，保证任何出口都不会绕过它。
 */
export function SettingsPanel({
  category: controlledCategory,
  onCategoryChange,
  onClose,
  onRegisterExitRequest,
  onRegisterBackRequest,
}: {
  category?: SettingsCategory | null;
  onCategoryChange?: (category: SettingsCategory | null) => void;
  onClose: () => void;
  onRegisterExitRequest?: (
    request: ((continuation: () => void) => void) | null,
  ) => void;
  onRegisterBackRequest?: (request: (() => void) | null) => void;
}) {
  const { t } = useTranslation();
  const form = useSettingsForm();
  const [localCategory, setLocalCategory] = useState<SettingsCategory | null>(null);
  const routeCategory = controlledCategory !== undefined ? controlledCategory : localCategory;
  const setRouteCategory = onCategoryChange ?? setLocalCategory;
  const [llmDirty, setLlmDirty] = useState(false);
  const llmActionsRef = useRef<LlmSettingsActions | null>(null);
  const [pendingExit, setPendingExit] = useState<PendingSettingsExit | null>(null);
  const [resolvingPendingExit, setResolvingPendingExit] = useState(false);
  const registerLlmActions = useCallback((actions: LlmSettingsActions | null) => {
    llmActionsRef.current = actions;
  }, []);
  // 其他自带「保存」的几块（网络代理、多设备同步）：有没存的改动时同样先问。
  const guardsRef = useRef(new Map<string, UnsavedEntry>());
  const [sectionDirty, setSectionDirty] = useState(false);
  const guardRegistry = useMemo<UnsavedRegistry>(
    () => ({
      set(id, entry) {
        if (entry) guardsRef.current.set(id, entry);
        else guardsRef.current.delete(id);
        setSectionDirty([...guardsRef.current.values()].some((item) => item.dirty));
      },
    }),
    [],
  );
  const externalExitRequestRef = useRef<(continuation: () => void) => void>(
    (continuation) => continuation(),
  );
  const backRequestRef = useRef<() => void>(() => undefined);
  // 设置面板自身随 .ca-app 宽度走窄屏下钻；非宽屏即紧凑。
  const settingsRef = useRef<HTMLDivElement>(null);
  const compact = useContainerWidth(settingsRef) !== "wide";

  // 手机 / 平板连不到电脑上的 Obsidian（只允许本机地址），「知识库 / Obsidian」整类不出现。
  const categories = useMemo(
    () => SETTINGS_CATEGORIES.filter((key) => key !== "obsidian" || !isMobile()),
    [],
  );
  const sections = useMemo(
    () =>
      SETTINGS_SECTIONS.map((section) => ({
        ...section,
        categories: section.categories.filter((key) => categories.includes(key)),
      })).filter((section) => section.categories.length > 0),
    [categories],
  );
  const activeCategory =
    routeCategory && categories.includes(routeCategory) ? routeCategory : categories[0];
  // 窄屏下「进入了某分类」才显示详情；宽屏始终显示当前分类。
  const inDetail = compact && routeCategory !== null;
  const shownCategory = compact ? (inDetail ? activeCategory : null) : activeCategory;

  function applySettingsExit(intent: PendingSettingsExit) {
    if (intent.kind === "category") {
      setRouteCategory(intent.category);
      return;
    }
    if (intent.kind === "external") {
      intent.continuation();
      return;
    }
    onClose();
  }

  function requestSettingsExit(intent: PendingSettingsExit) {
    if (intent.kind === "category" && intent.category === shownCategory) return;
    if ((activeCategory === "llm" && llmDirty) || sectionDirty) {
      setPendingExit(intent);
      return;
    }
    applySettingsExit(intent);
  }

  externalExitRequestRef.current = (continuation) =>
    requestSettingsExit({ kind: "external", continuation });
  // 系统返回是层级回退：窄屏详情先回分类列表，根层才关闭设置。
  // 两条路径都继续走 requestSettingsExit，因此 LLM 未保存保护不会被绕过。
  backRequestRef.current = () =>
    requestSettingsExit(inDetail ? { kind: "category", category: null } : { kind: "close" });

  useEffect(() => {
    if (!onRegisterExitRequest) return;
    const request = (continuation: () => void) =>
      externalExitRequestRef.current(continuation);
    onRegisterExitRequest(request);
    return () => onRegisterExitRequest(null);
  }, [onRegisterExitRequest]);

  useEffect(() => {
    if (!onRegisterBackRequest) return;
    const request = () => backRequestRef.current();
    onRegisterBackRequest(request);
    return () => onRegisterBackRequest(null);
  }, [onRegisterBackRequest]);

  async function saveAndContinue() {
    const intent = pendingExit;
    if (!intent) return;
    const llmPending = activeCategory === "llm" && llmDirty;
    const actions = llmActionsRef.current;
    if (llmPending && !actions) return;
    setResolvingPendingExit(true);
    let saved = llmPending && actions ? await actions.save() : true;
    if (saved) {
      for (const entry of [...guardsRef.current.values()]) {
        if (!entry.dirty) continue;
        const sectionActions = entry.actions();
        if (!sectionActions || !(await sectionActions.save())) {
          saved = false;
          break;
        }
      }
    }
    setResolvingPendingExit(false);
    if (!saved) return;
    if (llmPending) setLlmDirty(false);
    setPendingExit(null);
    applySettingsExit(intent);
  }

  function discardAndContinue() {
    if (!pendingExit) return;
    const intent = pendingExit;
    if (activeCategory === "llm" && llmDirty) {
      llmActionsRef.current?.discard();
      setLlmDirty(false);
    }
    for (const entry of guardsRef.current.values()) {
      if (entry.dirty) entry.actions()?.discard();
    }
    setPendingExit(null);
    applySettingsExit(intent);
  }

  // 竖屏下钻时：进入了某分类则顶栏显示该分类名 + 返回到分类列表；否则显示「设置」+ 关闭。
  const headerTitle = inDetail ? t(CATEGORY_META[activeCategory].i18nKey) : t("settings.title");
  const onHeaderBack = () =>
    requestSettingsExit(inDetail ? { kind: "category", category: null } : { kind: "close" });

  return (
    <div
      ref={settingsRef}
      className="relative flex h-full min-h-0 flex-1 flex-col bg-[var(--surface-app)] text-[var(--text-normal)]"
    >
      <ViewHeader
        title={headerTitle}
        level={inDetail ? "secondary" : "root"}
        onBack={onHeaderBack}
        backLabel={t("settings.back")}
      />

      {/* 侧栏分类 + 右侧分组卡片；竖屏改为「分类列表 → 下钻」 */}
      <div className="flex min-h-0 flex-1">
        {!compact && (
          <nav
            aria-label={t("settings.category")}
            className="flex w-52 flex-none flex-col gap-0.5 overflow-y-auto border-r border-[var(--border-subtle)] bg-[var(--surface-sidebar)] p-3"
          >
            {sections.map((section, index) => (
              <div key={section.labelKey ?? index} className={index > 0 ? "mt-3" : undefined}>
                {section.labelKey ? (
                  <p className="px-2.5 pb-1 ca-t-xs text-[var(--text-faint)]">{t(section.labelKey)}</p>
                ) : (
                  index > 0 && <div aria-hidden="true" className="mx-2.5 mb-2 border-t border-[var(--border-faint)]" />
                )}
                <div className="flex flex-col gap-0.5">
                  {section.categories.map((key) => {
                    const meta = CATEGORY_META[key];
                    const active = key === activeCategory;
                    return (
                      <button
                        key={key}
                        onClick={() => requestSettingsExit({ kind: "category", category: key })}
                        aria-current={active ? "page" : undefined}
                        className={`flex w-full items-center rounded-md px-2.5 py-1.5 text-left ca-t-sm transition ${
                          active
                            ? "bg-[var(--surface-card-hover)] font-medium text-[var(--text-strong)]"
                            : "text-[var(--text-normal)] hover:bg-[var(--surface-card-hover)]"
                        }`}
                      >
                        {t(meta.i18nKey)}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>
        )}

        {compact && !inDetail ? (
          <nav
            aria-label={t("settings.category")}
            className="min-h-0 flex-1 overflow-y-auto px-4 py-5"
          >
            <div className="mx-auto max-w-2xl space-y-5">
              {sections.map((section, index) => (
                <section key={section.labelKey ?? index} aria-label={section.labelKey ? t(section.labelKey) : undefined}>
                  {section.labelKey && (
                    <h3 className="mb-1.5 px-1 ca-t-xs text-[var(--text-faint)]">{t(section.labelKey)}</h3>
                  )}
                  <div className="divide-y divide-[var(--border-faint)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)]">
                    {section.categories.map((key) => {
                      const meta = CATEGORY_META[key];
                      return (
                        <button
                          key={key}
                          onClick={() => requestSettingsExit({ kind: "category", category: key })}
                          className="flex min-h-[52px] w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-[var(--surface-card-hover)] active:bg-[var(--surface-card-active)]"
                        >
                          <span className="flex-1 ca-t-md text-[var(--text-strong)]">{t(meta.i18nKey)}</span>
                          <ChevronRight className="h-4 w-4 flex-none text-[var(--text-faint)]" />
                        </button>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          </nav>
        ) : (
          <div className={`min-h-0 flex-1 overflow-y-auto ${compact ? "px-4 py-5" : "px-8 py-6"}`}>
            <div className="mx-auto max-w-2xl">
              {!compact && (
                <h2 className="mb-5 ca-t-xl font-semibold tracking-[-0.02em] text-[var(--text-strong)]">
                  {t(CATEGORY_META[activeCategory].i18nKey)}
                </h2>
              )}

              {form.loadError && (
                <div
                  role="alert"
                  className="mb-4 rounded-lg border border-[var(--status-err)] bg-[var(--status-err-bg)] px-3 py-2 text-xs leading-relaxed text-[var(--status-err)]"
                >
                  {t("settings.loadError", { error: form.loadError })}
                </div>
              )}

              {form.saveError && (
                <div
                  role="alert"
                  className="mb-4 rounded-lg border border-[var(--status-err)] bg-[var(--status-err-bg)] px-3 py-2 text-xs leading-relaxed text-[var(--status-err)]"
                >
                  {t("settings.saveError", { error: form.saveError })}
                </div>
              )}

              <UnsavedGuardContext.Provider value={guardRegistry}>
                {activeCategory === "appearance" && <AppearanceSection />}
                {activeCategory === "study" && <StudySection />}
                {activeCategory === "shortcuts" && <ShortcutsSection />}
                {activeCategory === "storage" && <StorageSection form={form} />}
                {activeCategory === "network" && <NetworkSection />}
                {activeCategory === "asr" && <AsrSection form={form} />}
                {activeCategory === "llm" && (
                  <>
                    <LlmSettingsPanel onDirtyChange={setLlmDirty} onRegisterActions={registerLlmActions} />
                    <AutoGenerateSection />
                    <AiUsageSection />
                  </>
                )}
                {activeCategory === "assistant" && (
                  <>
                    <SkillsSection />
                    <MemorySection />
                    <McpGroup />
                  </>
                )}
                {activeCategory === "prompts" && <PromptsSection />}
                {activeCategory === "sync" && <RemoteSyncSection />}
                {activeCategory === "semantic" && <SemanticSection />}
                {activeCategory === "obsidian" && <ObsidianSection />}
                {activeCategory === "courseware" && <CoursewareSection form={form} />}
                {activeCategory === "about" && <AboutSection />}
              </UnsavedGuardContext.Provider>
            </div>
          </div>
        )}
      </div>
      <Modal
        open={pendingExit !== null}
        onOpenChange={(open) => {
          if (!open) setPendingExit(null);
        }}
        locked={resolvingPendingExit}
        size="sm"
        title={t(
          activeCategory === "llm" && llmDirty
            ? "settings.unsavedChangesTitle"
            : "settings.unsavedChangesTitleGeneric",
        )}
        titleClassName="text-base"
        description={t("settings.unsavedChangesDescription")}
        descriptionClassName="mt-2 text-sm"
      >
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button
            variant="ghost"
            disabled={resolvingPendingExit}
            onClick={() => setPendingExit(null)}
          >
            {t("settings.keepEditing")}
          </Button>
          <Button
            variant="outline"
            disabled={resolvingPendingExit}
            onClick={discardAndContinue}
            className="text-[var(--status-err)]"
          >
            {t("settings.discardChanges")}
          </Button>
          <Button
            variant="primary"
            disabled={resolvingPendingExit}
            onClick={() => void saveAndContinue()}
          >
            {resolvingPendingExit
              ? t("llmSettings.saving")
              : t("settings.saveAndContinue")}
          </Button>
        </div>
      </Modal>
    </div>
  );
}
