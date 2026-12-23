import { useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { OBSIDIAN_CONFIG_KEY } from "@/lib/useObsidian";
import { DeepLinkRow } from "./DeepLinkRow";
import { Loader2, PlugZap } from "lucide-react";
import { Button } from "@/ui/button";
import { Switch } from "@/ui/switch";
import { ipc } from "@/lib/ipc";
import { isMobile } from "@/lib/platform";
import type {
  ObsidianCapabilities,
  ObsidianConfig,
  ObsidianConfigView,
  ObsidianPreset,
  ObsidianStatus,
  ObsidianTestResult,
} from "@/lib/types";
import { DEFAULT_NOTE_PATH_TEMPLATE, previewNotePath } from "@/lib/obsidianPath";
import { FIELD, Group, Row, SavedBadge, Select, StackRow } from "@/features/settings/primitives";
import { humanizeError } from "@/lib/errors";

const DEFAULT_URL = "https://127.0.0.1:27124/mcp/";

function toConfig(view: ObsidianConfigView): ObsidianConfig {
  const { has_token, ...config } = view;
  void has_token;
  return config;
}

/**
 * 设置 → 知识库 / Obsidian。
 *
 * 连接 Obsidian 的 MCP server，让助手能搜索、读取和修改笔记。写操作始终要用户点确认卡，
 * 这里只控制「允不允许写」以及写到哪个目录。API Key 走钥匙串，保存后不再显示。
 */
export function ObsidianSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const mobile = isMobile();
  const [config, setConfig] = useState<ObsidianConfig | null>(null);
  const [hasToken, setHasToken] = useState(false);
  const [token, setToken] = useState("");
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saved, setSaved] = useState("");
  const [error, setError] = useState("");
  const [testResult, setTestResult] = useState<ObsidianTestResult | null>(null);
  const [status, setStatus] = useState<ObsidianStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const refreshStatus = async () => {
    setChecking(true);
    try {
      setStatus(await ipc.obsidian.status());
    } catch {
      setStatus(null);
    } finally {
      setChecking(false);
    }
  };
  useEffect(() => {
    void refreshStatus();
  }, []);

  useEffect(() => {
    let cancelled = false;
    ipc.obsidian
      .getConfig()
      .then((view) => {
        if (cancelled) return;
        setConfig(toConfig(view));
        setHasToken(view.has_token);
        setLoadError("");
      })
      .catch((cause) => {
        if (!cancelled) setLoadError(humanizeError(cause));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  function patch(next: Partial<ObsidianConfig>) {
    setConfig((current) => (current ? { ...current, ...next } : current));
    setSaved("");
  }

  function changePreset(preset: ObsidianPreset) {
    setConfig((current) =>
      current
        ? {
            ...current,
            preset,
            // 两个推荐预设都走本机 Local REST API；自定义保留用户填的地址。
            url: preset === "custom" ? current.url : DEFAULT_URL,
            // Local REST API 的 HTTPS 证书由插件自己签发，默认需要跳过校验才能连上。
            tls_skip_verify: preset === "custom" ? current.tls_skip_verify : true,
          }
        : current,
    );
    setSaved("");
  }

  async function save(testAfter: boolean) {
    if (!config) return;
    setSaving(true);
    setError("");
    setSaved("");
    setTestResult(null);
    try {
      const trimmed = token.trim();
      if (trimmed) {
        await ipc.obsidian.setToken(trimmed);
        setToken("");
        setHasToken(true);
      }
      await ipc.obsidian.saveConfig(config);
      void queryClient.invalidateQueries({ queryKey: OBSIDIAN_CONFIG_KEY });
      setSaved(t("settings.obsidian.saved"));
      void refreshStatus();
      if (testAfter) await test();
    } catch (cause) {
      setError(humanizeError(cause));
    } finally {
      setSaving(false);
    }
  }

  async function test() {
    setTesting(true);
    setError("");
    setTestResult(null);
    try {
      setTestResult(await ipc.obsidian.test());
    } catch (cause) {
      setError(humanizeError(cause));
    } finally {
      setTesting(false);
    }
  }

  if (mobile) {
    return (
      <Group header={t("settings.obsidian.title")}>
        <p className="px-4 py-3 text-xs leading-relaxed text-[var(--text-muted)]">
          {t("settings.obsidian.desktopOnly")}
        </p>
      </Group>
    );
  }

  if (loadError) {
    return (
      <Group header={t("settings.obsidian.title")}>
        <p role="alert" className="px-4 py-3 text-xs leading-relaxed text-[var(--status-err)]">
          {t("settings.obsidian.loadError", { error: loadError })}
        </p>
      </Group>
    );
  }

  if (!config) {
    return (
      <Group header={t("settings.obsidian.title")}>
        <p className="px-4 py-3 text-xs text-[var(--text-muted)]">
          {t("settings.obsidian.loading")}
        </p>
      </Group>
    );
  }

  const capabilities: ObsidianCapabilities | null = testResult?.capabilities ?? null;
  const capabilityLabels: Array<
    ["search" | "read" | "list" | "create" | "update_section", string]
  > = [
    ["search", t("settings.obsidian.capSearch")],
    ["read", t("settings.obsidian.capRead")],
    ["list", t("settings.obsidian.capList")],
    ["create", t("settings.obsidian.capCreate")],
    ["update_section", t("settings.obsidian.capUpdate")],
  ];

  return (
    <>
      <Group header={t("settings.obsidian.title")} hint={t("settings.obsidian.setupHint")}>
        <Row label={t("settings.obsidian.enable")} layout="inline">
          <Switch
            checked={config.enabled}
            onCheckedChange={(enabled) => patch({ enabled })}
            aria-label={t("settings.obsidian.enable")}
          />
        </Row>
        {config.enabled && status && status.state !== "disabled" && (
          <Row label={t("settings.obsidian.status")} layout="inline">
            <div className="flex min-w-0 items-center gap-2" role="status">
              <span
                aria-hidden="true"
                className={`h-2 w-2 flex-none rounded-full ${
                  status.state === "online" ? "bg-[var(--status-ok)]" : "bg-[var(--status-err)]"
                }`}
              />
              <span className="min-w-0 text-[length:var(--fs-sm)] text-[var(--text-normal)]">
                {status.state === "online"
                  ? t("settings.obsidian.statusOnline", { server: status.server })
                  : t("settings.obsidian.statusOffline")}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={checking}
                onClick={() => void refreshStatus()}
              >
                {checking ? t("settings.obsidian.statusChecking") : t("settings.obsidian.statusRecheck")}
              </Button>
            </div>
          </Row>
        )}
        {config.enabled && <DeepLinkRow />}
        {config.enabled && status?.state === "offline" && (
          <p className="px-4 pb-3 text-xs leading-relaxed text-[var(--text-muted)]">{status.message}</p>
        )}
        <StackRow label={t("settings.obsidian.preset")} htmlFor="obsidian-preset" hint={t("settings.obsidian.presetHint")}>
          <Select
            id="obsidian-preset"
            value={config.preset}
            onChange={(event) => changePreset(event.target.value as ObsidianPreset)}
          >
            <option value="local_rest_api">{t("settings.obsidian.presetLocal")}</option>
            <option value="cyanheads">{t("settings.obsidian.presetCyanheads")}</option>
            <option value="custom">{t("settings.obsidian.presetCustom")}</option>
          </Select>
        </StackRow>
        <StackRow label={t("settings.obsidian.url")} htmlFor="obsidian-url" hint={t("settings.obsidian.urlHint")}>
          <input
            id="obsidian-url"
            className={FIELD}
            value={config.url}
            onChange={(event) => patch({ url: event.target.value })}
            placeholder={DEFAULT_URL}
            spellCheck={false}
          />
        </StackRow>
        <StackRow
          label={t("settings.obsidian.token")} htmlFor="obsidian-token"
          hint={t("settings.obsidian.tokenHint")}
          status={hasToken ? t("settings.obsidian.tokenConfigured") : undefined}
        >
          <input
            id="obsidian-token"
            className={FIELD}
            type="password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            placeholder={
              hasToken
                ? t("settings.obsidian.tokenPlaceholderSaved")
                : t("settings.obsidian.tokenPlaceholder")
            }
            autoComplete="off"
            spellCheck={false}
          />
        </StackRow>
        <Row
          label={t("settings.obsidian.allowCustomHost")}
          hint={t("settings.obsidian.allowCustomHostHint")}
          layout="inline"
        >
          <Switch
            checked={config.allow_custom_host}
            onCheckedChange={(allow_custom_host) => patch({ allow_custom_host })}
            aria-label={t("settings.obsidian.allowCustomHost")}
          />
        </Row>
        <Row
          label={t("settings.obsidian.tlsSkipVerify")}
          hint={t("settings.obsidian.tlsSkipVerifyHint")}
          layout="inline"
        >
          <Switch
            checked={config.tls_skip_verify}
            onCheckedChange={(tls_skip_verify) => patch({ tls_skip_verify })}
            aria-label={t("settings.obsidian.tlsSkipVerify")}
          />
        </Row>
      </Group>

      <Group header={t("settings.obsidian.permissions")} hint={t("settings.obsidian.privacy")}>
        <Row label={t("settings.obsidian.writeEnabled")} layout="inline">
          <Switch
            checked={config.write_enabled}
            onCheckedChange={(write_enabled) => patch({ write_enabled })}
            aria-label={t("settings.obsidian.writeEnabled")}
          />
        </Row>
        <StackRow
          label={t("settings.obsidian.writePrefix")} htmlFor="obsidian-write-prefix"
          hint={t("settings.obsidian.writePrefixHint")}
        >
          <input
            id="obsidian-write-prefix"
            className={FIELD}
            value={config.write_path_prefix}
            onChange={(event) => patch({ write_path_prefix: event.target.value })}
            placeholder={t("settings.obsidian.writePrefixPlaceholder")}
            spellCheck={false}
          />
        </StackRow>
        <StackRow
          label={t("settings.obsidian.pathTemplate")} htmlFor="obsidian-path-template"
          hint={t("settings.obsidian.pathTemplateHint")}
        >
          <input
            id="obsidian-path-template"
            className={`${FIELD} font-[family-name:var(--font-mono)] text-[length:var(--fs-sm)]`}
            value={config.note_path_template ?? ""}
            onChange={(event) => patch({ note_path_template: event.target.value })}
            placeholder={DEFAULT_NOTE_PATH_TEMPLATE}
            spellCheck={false}
          />
          <p className="mt-1.5 text-xs text-[var(--text-muted)]" aria-live="polite">
            {(() => {
              const preview = previewNotePath(config.note_path_template ?? "", {
                course: t("settings.obsidian.sampleCourse"),
                lecture: t("settings.obsidian.sampleLecture"),
                title: t("settings.obsidian.sampleTitle"),
                date: new Date().toISOString().slice(0, 10),
              });
              return preview ? (
                <>
                  {t("settings.obsidian.pathPreview")}{" "}
                  <span className="font-[family-name:var(--font-mono)] text-[var(--text-normal)]">{preview}</span>
                </>
              ) : (
                <span className="text-[var(--status-err)]">{t("settings.obsidian.pathNeedsTitle")}</span>
              );
            })()}
          </p>
        </StackRow>
        <StackRow label={t("settings.obsidian.vaultDir")} htmlFor="obsidian-vault-dir" hint={t("settings.obsidian.vaultDirHint")}>
          <div className="flex gap-2">
            <input
              id="obsidian-vault-dir"
              className={`${FIELD} min-w-0 flex-1 font-[family-name:var(--font-mono)] text-[length:var(--fs-sm)]`}
              value={config.vault_dir ?? ""}
              onChange={(event) => patch({ vault_dir: event.target.value })}
              placeholder={t("settings.obsidian.vaultDirPlaceholder")}
              spellCheck={false}
            />
            <Button
              size="sm"
              variant="outline"
              className="flex-none self-center"
              onClick={() =>
                void openDialog({ directory: true, multiple: false }).then((picked) => {
                  if (typeof picked === "string") patch({ vault_dir: picked });
                })
              }
            >
              {t("settings.obsidian.vaultDirPick")}
            </Button>
          </div>
        </StackRow>
        {Boolean(config.vault_dir?.trim()) && (
          <StackRow label={t("settings.obsidian.attachmentDir")} htmlFor="obsidian-attachment-dir" hint={t("settings.obsidian.attachmentDirHint")}>
            <input
              id="obsidian-attachment-dir"
              className={`${FIELD} font-[family-name:var(--font-mono)] text-[length:var(--fs-sm)]`}
              value={config.attachment_dir ?? ""}
              onChange={(event) => patch({ attachment_dir: event.target.value })}
              placeholder="附件/CoursePilot"
              spellCheck={false}
            />
          </StackRow>
        )}
        <Row
          label={t("settings.obsidian.dailyLog")}
          hint={t("settings.obsidian.dailyLogHint")}
          layout="inline"
        >
          <Switch
            checked={Boolean(config.daily_log_enabled)}
            onCheckedChange={(daily_log_enabled) => patch({ daily_log_enabled })}
            aria-label={t("settings.obsidian.dailyLog")}
          />
        </Row>
        {config.daily_log_enabled && (
          <StackRow label={t("settings.obsidian.dailyPath")} htmlFor="obsidian-daily-path" hint={t("settings.obsidian.dailyPathHint")}>
            <input
              id="obsidian-daily-path"
              className={`${FIELD} font-[family-name:var(--font-mono)] text-[length:var(--fs-sm)]`}
              value={config.daily_note_template ?? ""}
              onChange={(event) => patch({ daily_note_template: event.target.value })}
              placeholder="{date}.md"
              spellCheck={false}
            />
          </StackRow>
        )}
        <Row
          label={t("settings.obsidian.useInAnswers")}
          hint={t("settings.obsidian.useInAnswersHint")}
          layout="inline"
        >
          <Switch
            checked={Boolean(config.use_in_answers)}
            onCheckedChange={(use_in_answers) => patch({ use_in_answers })}
            aria-label={t("settings.obsidian.useInAnswers")}
          />
        </Row>
      </Group>

      <Group header={t("settings.obsidian.connection")} hint={t("settings.obsidian.connectionHint")}>
        <StackRow>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={saving || testing}
              onClick={() => void save(false)}
            >
              {saving && !testing ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
              {t("settings.obsidian.save")}
            </Button>
            <Button
              size="sm"
              variant="default"
              disabled={saving || testing}
              onClick={() => void save(true)}
            >
              {testing ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <PlugZap className="mr-1.5 h-3.5 w-3.5" />
              )}
              {t("settings.obsidian.saveAndTest")}
            </Button>
            {saved && <SavedBadge text={saved} />}
          </div>
        </StackRow>

        {testResult && (
          <div className="px-4 py-3 text-xs leading-relaxed">
            <p
              role={testResult.ok ? "status" : "alert"}
              className={testResult.ok ? "text-[var(--status-ok)]" : "text-[var(--status-err)]"}
            >
              {testResult.ok
                ? t("settings.obsidian.testOk", {
                    server: testResult.server,
                    count: testResult.tool_count,
                    ms: testResult.latency_ms,
                  })
                : t("settings.obsidian.testFailed", {
                    error: testResult.error ?? "",
                  })}
            </p>
            {capabilities && (
              <p className="mt-1.5 flex flex-wrap gap-1.5">
                {capabilityLabels.map(([key, label]) => (
                  <span
                    key={key}
                    className={`rounded-full px-2 py-0.5 ${
                      capabilities[key]
                        ? "bg-[var(--status-ok-bg)] text-[var(--status-ok)]"
                        : "bg-[var(--surface-card-hover)] text-[var(--text-faint)] line-through"
                    }`}
                  >
                    {label}
                  </span>
                ))}
              </p>
            )}
          </div>
        )}

        {error && (
          <p role="alert" className="px-4 py-3 text-xs leading-relaxed text-[var(--status-err)]">
            {error}
          </p>
        )}
      </Group>
    </>
  );
}
