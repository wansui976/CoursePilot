import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, Eye, EyeOff, LoaderCircle } from "lucide-react";
import { Button } from "@/ui/button";
import { Select } from "@/ui/select";
import { Switch } from "@/ui/switch";
import { FIELD } from "@/features/settings/primitives";
import { isChatGpt, isHuggingFace, isLocalLlm, isOpenRouter, isQoder, isTrae, isWorkBuddy } from "@/lib/llmPresets";
import type { LlmProfile, ProviderKind } from "@/lib/types";
import { ChatGptAccount } from "../ChatGptAccount";
import { HuggingFaceAccount } from "../HuggingFaceAccount";
import { OpenRouterLogin } from "../OpenRouterLogin";
import { QoderAccount } from "../QoderAccount";
import { TraeAccount } from "../TraeAccount";
import { WorkBuddyAccount } from "../WorkBuddyAccount";
import { EditorRow } from "./EditorRow";
import { LocalLlmRows } from "./LocalLlmRows";
import { ModelPicker, type ModelState } from "./ModelPicker";
import { isAccountChannel, isDeepSeekOfficial, requiresKey } from "./profiles";

const PROTOCOLS: ProviderKind[] = ["openai", "anthropic", "gemini", "ollama", "azure_openai"];

export interface EditorFeedback {
  text: string;
  error: boolean;
}

/**
 * 列表里展开的那份配置：名称、Key、模型、深度思考四行，地址和协议这类选了预设就不用碰的
 * 收进「连接设置」。底下是删除 / 测试 / 保存，就在改的地方旁边。
 */
export function ProfileEditor({
  id,
  draft,
  isNew,
  apiKey,
  hasKey,
  modelState,
  connectionOpen,
  saving,
  testing,
  dirty,
  feedback,
  onConnectionOpenChange,
  onChange,
  onKeyChange,
  onKeyFromLogin,
  onCredentialChange,
  onLocalStatusChange,
  onLoadModels,
  onTest,
  onSave,
  onDelete,
}: {
  id: string;
  draft: LlmProfile;
  isNew: boolean;
  apiKey: string;
  hasKey: boolean;
  modelState: ModelState | undefined;
  connectionOpen: boolean;
  saving: boolean;
  testing: boolean;
  dirty: boolean;
  feedback: EditorFeedback | null;
  onConnectionOpenChange: (open: boolean) => void;
  onChange: (patch: Partial<LlmProfile>) => void;
  onKeyChange: (key: string) => void;
  /** 在浏览器里登录拿到的 Key（OpenRouter）：填进这份配置并保存。 */
  onKeyFromLogin?: (key: string) => void | Promise<void>;
  /** 登录、退出了账号（Hugging Face）：这份配置算不算配好了 Key 要重查。 */
  onCredentialChange?: () => void;
  /** 本机小模型的文件下完、删掉了：列表那一行的小签要重查。 */
  onLocalStatusChange?: () => void;
  onLoadModels: (refresh: boolean) => void;
  onTest: () => void;
  onSave: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const [showKey, setShowKey] = useState(false);
  // Hugging Face 登录了就用账号，Key 那一行收起来。
  const [hfSignedIn, setHfSignedIn] = useState(false);
  const huggingFace = isHuggingFace(draft);
  const needsKey = requiresKey(draft);
  const showKeyField = needsKey && !(huggingFace && hfSignedIn);
  // 上层每次渲染都给一个新函数：放进 ref，免得账号那几行跟着重报一遍。
  const credentialChanged = useRef(onCredentialChange);
  useEffect(() => {
    credentialChanged.current = onCredentialChange;
  }, [onCredentialChange]);
  const onHfSignedIn = useCallback((signedIn: boolean) => {
    setHfSignedIn(signedIn);
    credentialChanged.current?.();
  }, []);
  // 积分通道的地址和协议是定死的（后端按主机认出它、请求地址写死），不给改。
  const accountChannel = isAccountChannel(draft);
  // 本机小模型：没有地址、Key、模型列表，换成选档、下文件、测速几行；「测试」也由测速代替。
  const local = isLocalLlm(draft);
  // Trae 的对话接口没有输出上限这个字段，地址和协议也定死：连接设置里没有东西可填。
  const hasConnection = !local && !isTrae(draft);
  const field = (name: string) => `llm-${name}-${draft.id}`;

  return (
    <div id={id} className="divide-y divide-[var(--border-faint)]">
      <EditorRow label={t("llmSettings.name")} htmlFor={field("name")} wide>
        <input
          id={field("name")}
          className={FIELD}
          value={draft.name}
          onChange={(event) => onChange({ name: event.target.value })}
        />
      </EditorRow>

      {/* 账号通道不填 Key：这里换成登录（积分通道先写风险说明）。 */}
      {isChatGpt(draft) && <ChatGptAccount />}
      {isWorkBuddy(draft) && <WorkBuddyAccount />}
      {isQoder(draft) && (
        <QoderAccount baseUrl={draft.base_url} onBaseUrlChange={(url) => onChange({ base_url: url })} />
      )}
      {isTrae(draft) && <TraeAccount />}
      {/* 官方登录、也能填 Key 的：登录在 Key 上面（OpenRouter 登录拿回的就是一把 Key）。 */}
      {huggingFace && <HuggingFaceAccount onSignedInChange={onHfSignedIn} />}
      {needsKey && isOpenRouter(draft) && onKeyFromLogin && <OpenRouterLogin onKey={onKeyFromLogin} />}

      {showKeyField && (
        <EditorRow label={t("llmSettings.apiKey")} htmlFor={field("key")} wide>
          <div className="relative">
            <input
              id={field("key")}
              type={showKey ? "text" : "password"}
              autoComplete="off"
              spellCheck={false}
              className={`${FIELD} pr-10`}
              value={apiKey}
              placeholder={hasKey ? "••••••••" : undefined}
              onChange={(event) => onKeyChange(event.target.value)}
            />
            <button
              type="button"
              aria-label={showKey ? t("llmSettings.hideKey") : t("llmSettings.showKey")}
              onClick={() => setShowKey((shown) => !shown)}
              className="ca-touch-44 absolute right-1 top-1/2 grid h-8 w-8 -translate-y-1/2 place-items-center rounded text-[var(--text-muted)] transition hover:text-[var(--text-strong)]"
            >
              {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
        </EditorRow>
      )}

      {local ? (
        <LocalLlmRows
          model={draft.model}
          onModelChange={(model) => onChange({ model })}
          onStatusChange={onLocalStatusChange}
        />
      ) : (
        <EditorRow label={t("llmSettings.model")} htmlFor={field("model")} wide>
          <ModelPicker
            id={field("model")}
            label={t("llmSettings.model")}
            value={draft.model}
            onChange={(model) => onChange({ model })}
            state={modelState}
            onLoad={onLoadModels}
          />
        </EditorRow>
      )}

      {/* 只有 DeepSeek 官方认关思考的参数，别家发过去会整个请求报错，后端也只对它发。 */}
      {draft.kind === "openai" && isDeepSeekOfficial(draft.base_url) && (
        <EditorRow label={t("llmSettings.thinking")} hint={t("llmSettings.thinkingHint")}>
          <Switch
            aria-label={t("llmSettings.thinking")}
            checked={Boolean(draft.thinking)}
            onCheckedChange={(next) => onChange({ thinking: next ? true : null })}
          />
        </EditorRow>
      )}

      {hasConnection && (
        <div>
          <button
            type="button"
            aria-expanded={connectionOpen}
            onClick={() => onConnectionOpenChange(!connectionOpen)}
            className="flex min-h-[44px] w-full items-center gap-1.5 px-4 text-left text-sm text-[var(--text-muted)] transition hover:text-[var(--text-strong)] sm:pl-11"
          >
            <ChevronRight
              aria-hidden="true"
              className={`-ml-0.5 h-3.5 w-3.5 flex-none transition-transform ${connectionOpen ? "rotate-90" : ""}`}
            />
            {t("llmSettings.connection")}
          </button>
          {connectionOpen && (
            <div className="divide-y divide-[var(--border-faint)] border-t border-[var(--border-faint)]">
              {!accountChannel && (
                <>
                  <EditorRow label={t("llmSettings.protocol")} htmlFor={field("kind")} wide>
                    <Select
                      id={field("kind")}
                      value={draft.kind}
                      onChange={(event) => onChange({ kind: event.target.value as ProviderKind })}
                    >
                      {PROTOCOLS.map((kind) => (
                        <option key={kind} value={kind}>
                          {t(`llmSettings.protocols.${kind}`)}
                        </option>
                      ))}
                    </Select>
                  </EditorRow>
                  <EditorRow
                    label={t("llmSettings.baseUrl")}
                    htmlFor={field("url")}
                    hint={
                      draft.kind === "azure_openai"
                        ? t("llmSettings.baseUrlHintAzure")
                        : draft.kind === "ollama"
                          ? t("llmSettings.baseUrlHintOllama")
                          : t("llmSettings.baseUrlHint")
                    }
                    wide
                  >
                    <input
                      id={field("url")}
                      className={FIELD}
                      spellCheck={false}
                      value={draft.base_url}
                      onChange={(event) => onChange({ base_url: event.target.value })}
                    />
                  </EditorRow>
                </>
              )}
              {draft.kind === "azure_openai" && (
                <>
                  <EditorRow label={t("llmSettings.apiVersion")} htmlFor={field("version")} wide>
                    <input
                      id={field("version")}
                      className={FIELD}
                      value={draft.api_version ?? ""}
                      placeholder="2024-10-21"
                      onChange={(event) => onChange({ api_version: event.target.value || null })}
                    />
                  </EditorRow>
                  <EditorRow label={t("llmSettings.deployment")} htmlFor={field("deployment")} wide>
                    <input
                      id={field("deployment")}
                      className={FIELD}
                      value={draft.deployment ?? ""}
                      placeholder={draft.model}
                      onChange={(event) => onChange({ deployment: event.target.value || null })}
                    />
                  </EditorRow>
                </>
              )}
              <EditorRow
                label={t("llmSettings.maxOutput")}
                hint={t("llmSettings.maxOutputHint")}
                htmlFor={field("max")}
              >
                <input
                  id={field("max")}
                  type="number"
                  min={1}
                  inputMode="numeric"
                  className={`${FIELD.replace("w-full", "w-28")} text-right tabular-nums`}
                  value={draft.max_output_tokens ?? ""}
                  placeholder={t("llmSettings.maxOutputPlaceholder")}
                  onChange={(event) =>
                    onChange({
                      max_output_tokens: event.target.value
                        ? Math.max(1, Math.floor(Number(event.target.value)))
                        : null,
                    })
                  }
                />
              </EditorRow>
              {!accountChannel && (
                <EditorRow
                  label={t("llmSettings.modelsPath")}
                  hint={t("llmSettings.modelsPathHint")}
                  htmlFor={field("models-path")}
                  wide
                >
                  <input
                    id={field("models-path")}
                    className={FIELD}
                    spellCheck={false}
                    value={draft.models_path ?? ""}
                    placeholder="models"
                    onChange={(event) => onChange({ models_path: event.target.value || null })}
                  />
                </EditorRow>
              )}
              {draft.kind !== "ollama" && !accountChannel && (
                <EditorRow label={t("llmSettings.noKeyRequired")}>
                  <Switch
                    aria-label={t("llmSettings.noKeyRequired")}
                    checked={!needsKey}
                    onCheckedChange={(next) => onChange({ key_required: next ? false : true })}
                  />
                </EditorRow>
              )}
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 sm:pl-9">
        <Button
          size="sm"
          variant="ghost"
          className="text-[var(--text-muted)] hover:text-[var(--status-err)]"
          disabled={saving}
          onClick={onDelete}
        >
          {isNew ? t("llmSettings.cancel") : t("llmSettings.delete")}
        </Button>
        {feedback && (
          <span
            role={feedback.error ? "alert" : "status"}
            className={`min-w-0 flex-1 basis-40 break-words text-xs leading-relaxed ${
              feedback.error ? "text-[var(--status-err)]" : "text-[var(--status-ok)]"
            }`}
          >
            {feedback.text}
          </span>
        )}
        <div className="ml-auto flex items-center gap-2">
          {!local && (
            <Button size="sm" variant="ghost" disabled={testing || saving} onClick={onTest}>
              {testing && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
              {t("llmSettings.test")}
            </Button>
          )}
          <Button size="sm" variant="primary" disabled={saving || (!dirty && !isNew)} onClick={onSave}>
            {saving ? t("llmSettings.saving") : t("llmSettings.save")}
          </Button>
        </div>
      </div>
    </div>
  );
}
