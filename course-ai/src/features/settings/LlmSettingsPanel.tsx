import { Fragment, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { ChevronDown, ChevronRight, Cpu, Plus } from "lucide-react";
import { Button } from "@/ui/button";
import { ipc } from "@/lib/ipc";
import type { LocalLlmStatus } from "@/lib/ipc";
import { isLocalLlm, presetFor } from "@/lib/llmPresets";
import { qk } from "@/lib/queryKeys";
import type { LlmProfile } from "@/lib/types";
import { Group, GroupError, GroupLoading, HintButton } from "./primitives";
import { AddModelDialog } from "./llm/AddModelDialog";
import { LocalRewriteRow } from "./llm/LocalRewriteRow";
import type { ModelState } from "./llm/ModelPicker";
import { ProfileEditor, type EditorFeedback } from "./llm/ProfileEditor";
import { humanizeError } from "@/lib/errors";
import {
  isUnofficialChannel,
  newProfileId,
  requiresKey,
  rowName,
  ROUTING_TASKS,
  sameConnection,
  sameProfile,
} from "./llm/profiles";

/** 展开着的那份配置：改的是它的草稿，保存时才进列表。 */
interface Editing {
  id: string;
  isNew: boolean;
  draft: LlmProfile;
  /** 这次新填的 Key（空 = 不改）。 */
  key: string;
}

export interface LlmSettingsActions {
  save: () => Promise<boolean>;
  discard: () => void;
}

interface LlmSettingsPanelProps {
  onDirtyChange?: (dirty: boolean) => void;
  onRegisterActions?: (actions: LlmSettingsActions | null) => void;
}

/** 改了这些，之前拉到的模型列表就不算数了。 */
const CONNECTION_FIELDS = ["kind", "base_url", "api_version", "models_path", "deployment"];

/** 已存的列表和默认模型：从路由推断（任一任务指向的配置），否则第一个。 */
async function readSaved(): Promise<{ list: LlmProfile[]; active: string | null }> {
  const list = await ipc.ai.getProfiles();
  let active: string | null = list[0]?.id ?? null;
  const routingRaw = await ipc.settings.get("llm_task_routing");
  if (routingRaw) {
    try {
      const routing = JSON.parse(routingRaw) as Record<string, string | null>;
      const hit = ROUTING_TASKS.map((task) => routing[task]).find(
        (value) => value && list.some((profile) => profile.id === value),
      );
      if (hit) active = hit;
    } catch {
      // 路由 JSON 损坏时用第一个；读取出错则交给外层显示。
    }
  }
  return { list, active };
}

async function readKeyFlags(list: LlmProfile[]): Promise<Record<string, boolean>> {
  return Object.fromEntries(
    await Promise.all(
      list.map(async ({ id }) => [id, await ipc.ai.hasApiKey(id).catch(() => false)] as const),
    ),
  );
}

/**
 * 设置 → 大模型 → 模型：每份配置一行（单选点是默认模型，名字，模型名；缺 Key、非官方才挂小签），
 * 点一行在原地展开编辑，一次只开一个。保存跟着展开的那份走；设默认、删除点了就存。
 *
 * 后端一次存整份列表和路由：存一份时把它换进已存的列表里一起提交，Key 只带这一份新填的。
 */
export function LlmSettingsPanel({ onDirtyChange, onRegisterActions }: LlmSettingsPanelProps = {}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  // 已存的列表。没保存的改动只在 editing 里。
  const [profiles, setProfiles] = useState<LlmProfile[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [hasKey, setHasKey] = useState<Record<string, boolean>>({});
  // 加载完成前列表是空的：这段时间（或加载失败后）保存，会用空列表盖掉磁盘上的全部配置与 Key。
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadToken, setReloadToken] = useState(0);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [connectionOpen, setConnectionOpen] = useState(false);
  const [modelState, setModelState] = useState<Record<string, ModelState>>({});
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [feedback, setFeedback] = useState<EditorFeedback | null>(null);
  const [listError, setListError] = useState("");
  const [adding, setAdding] = useState(false);
  // 本机 Ollama 检测结果：null = 没检测到（或还没检测完）。
  const [localOllama, setLocalOllama] = useState<string[] | null>(null);
  // 本机小模型各档的文件下了没有：列表那一行没下就挂「还没下载」。
  const [localLlm, setLocalLlm] = useState<LocalLlmStatus | null>(null);

  const saved = editing ? profiles.find((profile) => profile.id === editing.id) : undefined;
  const dirty =
    editing !== null &&
    (editing.isNew || editing.key !== "" || !saved || !sameProfile(editing.draft, saved));
  const effectiveActive =
    activeId && profiles.some((profile) => profile.id === activeId) ? activeId : (profiles[0]?.id ?? null);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const saveRef = useRef<() => Promise<boolean>>(async () => false);
  const discardRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!onRegisterActions) return;
    onRegisterActions({ save: () => saveRef.current(), discard: () => discardRef.current() });
    return () => onRegisterActions(null);
  }, [onRegisterActions]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError("");
    setEditing(null);
    setHasKey({});
    setModelState({});
    setListError("");
    void (async () => {
      try {
        const { list, active } = await readSaved();
        if (cancelled) return;
        // 先放出列表、结束加载，再查 Key：钥匙串在部分平台很慢，不能挡住编辑。
        setProfiles(list);
        setActiveId(active);
        setLoading(false);
        const flags = await readKeyFlags(list);
        if (!cancelled) setHasKey(flags);
      } catch (error) {
        if (cancelled) return;
        setProfiles([]);
        setActiveId(null);
        setLoading(false);
        setLoadError(t("llmSettings.loadError", { error: humanizeError(error) }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadToken, t]);

  // 后台同步并进了别的设备的配置：换上新列表，不然接着保存会拿旧列表把刚同步来的删掉。
  // 正在改的草稿留着；没改过的那份直接换成新的。
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    let cancelled = false;
    const unlisten = listen("remote-sync:llm", () => {
      void (async () => {
        const { list, active } = await readSaved();
        if (cancelled) return;
        setProfiles(list);
        setActiveId(active);
        setModelState({});
        if (!dirtyRef.current) {
          setEditing((current) => {
            const draft = current && list.find((profile) => profile.id === current.id);
            return current && draft ? { ...current, draft: { ...draft } } : null;
          });
        }
        const flags = await readKeyFlags(list);
        if (!cancelled) setHasKey(flags);
      })().catch(() => {});
    }).catch(() => () => {});
    return () => {
      cancelled = true;
      void unlisten.then((fn) => fn());
    };
  }, []);

  // 很多人已经用 Ollama 拉好了模型，却不知道这里能直接接上：检测到就在列表里给一行「添加」。
  useEffect(() => {
    let cancelled = false;
    void ipc.ai
      .detectOllama()
      .then((models) => {
        if (!cancelled) setLocalOllama(models);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const hasLocalProfile = profiles.some(isLocalLlm) || Boolean(editing && isLocalLlm(editing.draft));
  function refreshLocalLlm() {
    void ipc.localLlm
      .status()
      .then(setLocalLlm)
      .catch(() => {});
  }
  useEffect(() => {
    if (!hasLocalProfile) return;
    let cancelled = false;
    void ipc.localLlm
      .status()
      .then((status) => {
        if (!cancelled) setLocalLlm(status);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [hasLocalProfile]);

  /** 存一整份列表；路由全部指到 active。成功后才改界面上的列表。 */
  async function persist(list: LlmProfile[], active: string | null, keys: Record<string, string>) {
    const routing: Record<string, string> = {};
    if (active) for (const task of ROUTING_TASKS) routing[task] = active;
    await ipc.ai.saveProfiles(JSON.stringify(list), JSON.stringify(routing), keys);
    // 默认模型换了：本机小模型写的那些要不要重写，重新算一次。
    void queryClient.invalidateQueries({ queryKey: qk.localRewrite.offer() });
    setProfiles(list);
    setActiveId(active);
    setHasKey((flags) => {
      const next = { ...flags };
      for (const id of Object.keys(keys)) next[id] = true;
      return next;
    });
  }

  function validationError(edit: Editing): string | null {
    const profile = edit.draft;
    if (!profile.name.trim()) return t("llmSettings.validationName");
    if (!profile.model.trim()) return t("llmSettings.validationModel");
    // 其余协议留空会落到各自官方地址；OpenAI 兼容 / Azure 没有可靠默认值。
    if ((profile.kind === "openai" || profile.kind === "azure_openai") && !profile.base_url.trim()) {
      return t("llmSettings.validationBaseUrl");
    }
    if (
      profile.max_output_tokens != null &&
      (!Number.isFinite(profile.max_output_tokens) ||
        profile.max_output_tokens < 1 ||
        profile.max_output_tokens > 1_000_000)
    ) {
      return t("llmSettings.validationMaxOutput");
    }
    // 已存的 Key 只属于旧地址：改了连接信息又没重新填 Key，后端会拒绝保存。先在这里说清楚。
    const before = profiles.find((p) => p.id === profile.id);
    if (
      before &&
      profile.kind !== "ollama" &&
      !sameConnection(before, profile) &&
      hasKey[profile.id] &&
      !edit.key
    ) {
      return t("llmSettings.validationKeyAfterChange");
    }
    return null;
  }

  /** `loginKey`：在浏览器里登录拿回的 Key（OpenRouter），填进这份配置一起存。 */
  async function save(loginKey?: string): Promise<boolean> {
    if (loading || loadError) return false;
    if (!editing) return true;
    const edit = loginKey ? { ...editing, key: loginKey } : editing;
    const problem = validationError(edit);
    if (problem) {
      setFeedback({ text: problem, error: true });
      return false;
    }
    const { draft, key } = edit;
    // 新加的、或者改着的时候别的设备把它删了：接在末尾。
    const list = !profiles.some((p) => p.id === draft.id) ? [...profiles, draft] : profiles.map((p) => (p.id === draft.id ? draft : p));
    const active = effectiveActive ?? draft.id;
    setSaving(true);
    try {
      await persist(list, active, key ? { [draft.id]: key } : {});
      setEditing(null);
      setFeedback(null);
      return true;
    } catch (error) {
      setFeedback({ text: t("llmSettings.saveFailed", { error: humanizeError(error) }), error: true });
      return false;
    } finally {
      setSaving(false);
    }
  }

  function discard() {
    setEditing(null);
    setFeedback(null);
  }

  saveRef.current = () => save();
  discardRef.current = discard;

  /** 换到别的配置、收起之前：有没保存的改动先问一句。 */
  async function leaveEditing(): Promise<boolean> {
    if (!dirty) return true;
    return confirmDialog(t("llmSettings.discardConfirm"), {
      title: t("llmSettings.discardTitle"),
      kind: "warning",
      okLabel: t("llmSettings.discardLabel"),
      cancelLabel: t("llmSettings.keepEditing"),
    }).catch(() => false);
  }

  function startEditing(draft: LlmProfile, isNew: boolean, openConnection = false) {
    setEditing({ id: draft.id, isNew, draft, key: "" });
    setConnectionOpen(openConnection);
    setFeedback(null);
  }

  async function toggleRow(profile: LlmProfile) {
    if (!(await leaveEditing())) return;
    if (editing?.id === profile.id) discard();
    else startEditing({ ...profile }, false);
  }

  async function setDefault(id: string) {
    if (id === effectiveActive || saving || loading || loadError) return;
    setListError("");
    setSaving(true);
    try {
      await persist(profiles, id, {});
    } catch (error) {
      setListError(t("llmSettings.saveFailed", { error: humanizeError(error) }));
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!editing) return;
    // 还没存过的新配置：直接丢掉。
    if (editing.isNew) {
      discard();
      return;
    }
    const target = editing.draft;
    const ok = await confirmDialog(t("llmSettings.deleteConfirm", { name: target.name }), {
      title: t("llmSettings.deleteTitle"),
      kind: "warning",
      okLabel: t("llmSettings.delete"),
      cancelLabel: t("llmSettings.cancel"),
    }).catch(() => false);
    if (!ok) return;
    const list = profiles.filter((p) => p.id !== target.id);
    // 删掉的正好是默认：交给剩下的第一个，别留下「路由写成空、界面显示第一个」的分裂状态。
    const active = effectiveActive === target.id ? (list[0]?.id ?? null) : effectiveActive;
    setSaving(true);
    try {
      await persist(list, active, {});
      discard();
      setModelState((state) => {
        const next = { ...state };
        delete next[target.id];
        return next;
      });
    } catch (error) {
      setFeedback({ text: t("llmSettings.saveFailed", { error: humanizeError(error) }), error: true });
    } finally {
      setSaving(false);
    }
  }

  function updateDraft(patch: Partial<LlmProfile>) {
    setFeedback(null);
    if (editing && CONNECTION_FIELDS.some((name) => name in patch)) {
      const id = editing.id;
      setModelState((state) => {
        if (!state[id]) return state;
        const next = { ...state };
        delete next[id];
        return next;
      });
    }
    setEditing((current) => {
      if (!current) return current;
      const draft = { ...current.draft, ...patch };
      // Ollama 没有鉴权通道，别把「必须填 Key」留在配置里。
      if (draft.kind === "ollama") draft.key_required = null;
      return { ...current, draft };
    });
  }

  async function fetchModels(profile: LlmProfile, key: string, refresh: boolean) {
    const id = profile.id;
    setModelState((state) => ({
      ...state,
      [id]: { ...(state[id] ?? { models: [] }), loading: true, error: undefined },
    }));
    try {
      const list = await ipc.ai.listModels(profile, key || null, refresh);
      setModelState((state) => ({
        ...state,
        [id]: { models: list.models, fetchedAt: list.fetched_at, note: list.note ?? undefined },
      }));
      // 模型名还空着就顺手填第一个。
      if (!profile.model.trim() && list.models[0]) {
        const first = list.models[0].id;
        setEditing((current) =>
          current?.id === id && !current.draft.model.trim()
            ? { ...current, draft: { ...current.draft, model: first } }
            : current,
        );
      }
      return list;
    } catch (error) {
      setModelState((state) => ({
        ...state,
        [id]: { ...(state[id] ?? { models: [] }), loading: false, error: humanizeError(error) },
      }));
      throw error;
    }
  }

  async function test() {
    if (!editing) return;
    setTesting(true);
    setFeedback(null);
    try {
      const list = await fetchModels(editing.draft, editing.key, true);
      setFeedback({ text: t("llmSettings.testOk", { count: list.models.length }), error: false });
    } catch (error) {
      setFeedback({ text: humanizeError(error), error: true });
    } finally {
      setTesting(false);
    }
  }

  async function addPreset(key: string) {
    if (!(await leaveEditing())) return;
    if (key === "ollama" && localOllama?.length) {
      addLocalOllama(localOllama);
      return;
    }
    if (key === "local") {
      await addLocalLlm();
      return;
    }
    const preset = presetFor(key);
    startEditing(
      {
        id: newProfileId(),
        name: preset.custom ? t("llmSettings.newProfile") : preset.name,
        kind: preset.kind,
        base_url: preset.base_url,
        model: preset.model,
        ...(preset.api_version ? { api_version: preset.api_version } : {}),
        ...(preset.keyRequired === false ? { key_required: false } : {}),
      },
      true,
      Boolean(preset.custom) || preset.kind === "azure_openai",
    );
  }

  async function addUrl(baseUrl: string) {
    if (!(await leaveEditing())) return;
    let name = t("llmSettings.newProfile");
    try {
      name = new URL(baseUrl).host;
    } catch {
      // 不是合法地址就用默认名，保存时由校验说话。
    }
    startEditing({ id: newProfileId(), name, kind: "openai", base_url: baseUrl, model: "" }, true, true);
  }

  /** 本机小模型：按这台电脑的内存先选好一档（内存不够推荐时也先给轻的那档，展开处会说明）。 */
  async function addLocalLlm() {
    const preset = presetFor("local");
    const status = await ipc.localLlm.status().catch(() => null);
    if (status) setLocalLlm(status);
    const recommended = status?.models.find((model) => model.tier === status.recommendedTier);
    startEditing(
      {
        id: newProfileId(),
        name: preset.name,
        kind: preset.kind,
        base_url: preset.base_url,
        model: recommended?.id ?? preset.model,
        key_required: false,
      },
      true,
    );
  }

  function addLocalOllama(models: string[]) {
    const preset = presetFor("ollama");
    // 嵌入模型（nomic-embed-text 之类）不能聊天，默认挑第一个不是嵌入的。
    const chat = models.find((name) => !/embed/i.test(name)) ?? models[0] ?? preset.model;
    const profile: LlmProfile = {
      id: newProfileId(),
      name: t("llmSettings.localOllamaName"),
      kind: "ollama",
      base_url: preset.base_url,
      model: chat,
      key_required: false,
    };
    startEditing(profile, true);
    void fetchModels(profile, "", false).catch(() => {});
  }

  const ready = !loading && !loadError;
  const showOllama =
    ready &&
    localOllama !== null &&
    !profiles.some((profile) => profile.kind === "ollama") &&
    !(editing?.isNew && editing.draft.kind === "ollama");
  const rows: { profile: LlmProfile; isNew: boolean }[] = profiles.map((profile) => ({ profile, isNew: false }));
  if (editing?.isNew) rows.push({ profile: editing.draft, isNew: true });

  return (
    <Group header={t("settings.llm.profilesGroup")}>
      {loading && (
        <GroupLoading label={t("llmSettings.loading")} />
      )}
      {loadError && (
        <GroupError error={loadError} onRetry={() => setReloadToken((n) => n + 1)} />
      )}
      {ready && rows.length === 0 && (
        <p className="px-4 py-3 text-sm text-[var(--text-muted)]">{t("llmSettings.empty")}</p>
      )}
      {ready &&
        rows.map(({ profile: row, isNew }) => {
          const open = editing?.id === row.id;
          const shown = open && editing ? editing.draft : row;
          const isDefault = !isNew && effectiveActive === row.id;
          const missingKey = !isNew && requiresKey(row) && hasKey[row.id] === false;
          const local = isLocalLlm(shown) ? localLlm?.models.find((model) => model.id === shown.model) : undefined;
          const editorId = `llm-editor-${row.id}`;
          return (
            <Fragment key={row.id}>
              <div className={`flex items-center gap-3 px-4 ${open ? "bg-[var(--surface-card-hover)]" : ""}`}>
                <button
                  type="button"
                  aria-pressed={isDefault}
                  aria-label={t("llmSettings.setDefaultNamed", { name: shown.name || t("llmSettings.unnamed") })}
                  title={isDefault ? t("llmSettings.isDefault") : t("llmSettings.setDefault")}
                  disabled={isNew || saving}
                  onClick={() => void setDefault(row.id)}
                  className={`ca-hit-expand relative grid h-4 w-4 flex-none place-items-center rounded-full border-[1.5px] transition disabled:opacity-40 ${
                    isDefault ? "border-[var(--text-strong)]" : "border-[var(--border-control)] hover:border-[var(--text-muted)]"
                  }`}
                >
                  {isDefault && <span className="h-2 w-2 rounded-full bg-[var(--text-strong)]" />}
                </button>
                <button
                  type="button"
                  aria-expanded={open}
                  aria-controls={open ? editorId : undefined}
                  onClick={() => void (open ? closeRow() : toggleRow(row))}
                  className="flex min-h-[48px] min-w-0 flex-1 items-center gap-2 py-2.5 text-left"
                >
                  {/* 窄屏放不下时先让模型名省略，名字留着。 */}
                  <span className="max-w-[60%] flex-none truncate text-sm font-medium text-[var(--text-strong)]">
                    {rowName(shown) || t("llmSettings.unnamed")}
                  </span>
                  <span className="min-w-0 truncate font-[family-name:var(--font-mono)] text-xs text-[var(--text-muted)]">
                    {local?.fileName ?? shown.model}
                  </span>
                  {isUnofficialChannel(shown) && (
                    <span className="ca-row-tag ml-0 flex-none" data-tone="warn">
                      {t("llmSettings.unofficial")}
                    </span>
                  )}
                  {missingKey && (
                    <span className="ca-row-tag ml-0 flex-none" data-tone="err">
                      {t("llmSettings.missingKey")}
                    </span>
                  )}
                  {local && !local.installed && (
                    <span className="ca-row-tag ml-0 flex-none" data-tone="warn">
                      {t("localLlm.notDownloaded")}
                    </span>
                  )}
                  {open ? (
                    <ChevronDown aria-hidden="true" className="ml-auto h-4 w-4 flex-none text-[var(--text-faint)]" />
                  ) : (
                    <ChevronRight aria-hidden="true" className="ml-auto h-4 w-4 flex-none text-[var(--text-faint)]" />
                  )}
                </button>
              </div>
              {open && editing && (
                <ProfileEditor
                  id={editorId}
                  draft={editing.draft}
                  isNew={editing.isNew}
                  apiKey={editing.key}
                  hasKey={Boolean(hasKey[editing.id])}
                  modelState={modelState[editing.id]}
                  connectionOpen={connectionOpen}
                  saving={saving}
                  testing={testing}
                  dirty={dirty}
                  feedback={feedback}
                  onConnectionOpenChange={setConnectionOpen}
                  onChange={updateDraft}
                  onKeyChange={(key) => {
                    setFeedback(null);
                    setEditing((current) => (current ? { ...current, key } : current));
                  }}
                  onKeyFromLogin={async (key) => {
                    setFeedback(null);
                    setEditing((current) => (current ? { ...current, key } : current));
                    await save(key);
                  }}
                  onCredentialChange={() => {
                    const id = editing.id;
                    void queryClient.invalidateQueries({ queryKey: qk.localRewrite.offer() });
                    void ipc.ai
                      .hasApiKey(id)
                      .then((has) => setHasKey((flags) => (flags[id] === has ? flags : { ...flags, [id]: has })))
                      .catch(() => {});
                  }}
                  onLocalStatusChange={refreshLocalLlm}
                  onLoadModels={(refresh) =>
                    void fetchModels(editing.draft, editing.key, refresh).catch(() => {})
                  }
                  onTest={() => void test()}
                  onSave={() => void save()}
                  onDelete={() => void remove()}
                />
              )}
            </Fragment>
          );
        })}
      {listError && (
        <p role="alert" className="px-4 py-2.5 text-sm text-[var(--status-err)]">
          {listError}
        </p>
      )}
      {ready && <LocalRewriteRow />}
      {showOllama && localOllama && (
        <div className="flex min-h-[48px] items-center gap-3 px-4 py-2">
          <Cpu aria-hidden="true" className="h-4 w-4 flex-none text-[var(--text-faint)]" />
          <span className="text-sm text-[var(--text-normal)]">{t("llmSettings.localOllama")}</span>
          {localOllama.length > 0 ? (
            <Button
              size="sm"
              variant="outline"
              className="ml-auto"
              aria-label={t("llmSettings.localOllamaAdd")}
              onClick={() => void addPreset("ollama")}
            >
              <Plus className="h-3.5 w-3.5" />
              {t("llmSettings.add")}
            </Button>
          ) : (
            <span className="flex items-center gap-1 text-sm text-[var(--text-muted)]">
              {t("llmSettings.localOllamaNoModels")}
              <HintButton label={t("llmSettings.localOllama")} hint={t("llmSettings.localOllamaNoModelsHint")} />
            </span>
          )}
        </div>
      )}
      {ready && (
        <div className="px-4 py-2.5">
          <Button size="sm" variant="outline" onClick={() => setAdding(true)} data-tour="llm-add">
            <Plus className="h-3.5 w-3.5" />
            {t("llmSettings.addModel")}
          </Button>
        </div>
      )}
      <AddModelDialog
        open={adding}
        onOpenChange={setAdding}
        onPick={(key) => void addPreset(key)}
        onPickUrl={(url) => void addUrl(url)}
      />
    </Group>
  );

  async function closeRow() {
    if (!(await leaveEditing())) return;
    discard();
  }
}
