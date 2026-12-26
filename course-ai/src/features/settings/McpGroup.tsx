import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, RotateCcw } from "lucide-react";
import { Switch } from "@/ui/switch";
import { Button } from "@/ui/button";
import { CodeBlock } from "@/ui/CodeBlock";
import { ipc, type McpStatus } from "@/lib/ipc";
import { Group, GroupError, Row, StackRow } from "@/features/settings/primitives";
import { claudeCodeCommand, genericConfig } from "@/lib/mcpConfig";

/**
 * 设置 → 大模型 → 接入其他 AI 工具（MCP）。只在电脑上出现。
 *
 * 打开后应用在本机起一个 MCP 接口，Claude Code、Cursor 这类工具连上就能读课程资料。
 * 只读、只有本机能连、要令牌；令牌和地址写进下面那两段可复制的配置里。
 */
export function McpGroup() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let alive = true;
    ipc.mcp
      .status()
      .then((next) => alive && setStatus(next))
      .catch((err: unknown) => alive && setError(err));
    return () => {
      alive = false;
    };
  }, []);

  async function run(action: () => Promise<McpStatus>) {
    setBusy(true);
    setError(null);
    try {
      setStatus(await action());
    } catch (err) {
      setError(err);
      setStatus(await ipc.mcp.status().catch(() => status));
    } finally {
      setBusy(false);
    }
  }

  if (!status) {
    return error != null ? (
      <Group header={t("settings.mcp.group")}>
        <GroupError error={error} />
      </Group>
    ) : null;
  }
  // 手机上没有能连进来的本机 AI 工具：整组不出现。
  if (!status.supported) return null;

  const ready = status.running && status.url && status.token;
  return (
    <Group header={t("settings.mcp.group")} hint={t("settings.mcp.hint", { count: status.tools.length })}>
      <Row
        label={t("settings.mcp.toggle")}
        htmlFor="mcp-enabled"
        layout="inline"
        status={!busy && ready ? t("settings.mcp.runningAt", { url: status.url }) : undefined}
      >
        <div className="flex items-center gap-2">
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--text-muted)]" aria-hidden="true" />}
          <Switch
            id="mcp-enabled"
            checked={status.enabled}
            aria-label={t("settings.mcp.toggle")}
            onCheckedChange={(next) => {
              if (!busy) void run(() => ipc.mcp.setEnabled(next));
            }}
          />
        </div>
      </Row>
      {ready && status.url && status.token && (
        <StackRow label={t("settings.mcp.configTitle")} hint={t("settings.mcp.configHint")}>
          <div className="space-y-3">
            <div>
              <p className="mb-1 text-xs text-[var(--text-muted)]">{t("settings.mcp.claudeCode")}</p>
              <CodeBlock code={claudeCodeCommand(status.url, status.token)} lang="bash" />
            </div>
            <div>
              <p className="mb-1 text-xs text-[var(--text-muted)]">{t("settings.mcp.generic")}</p>
              <CodeBlock code={genericConfig(status.url, status.token)} lang="json" />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="default"
                disabled={busy}
                onClick={() => void run(() => ipc.mcp.resetToken())}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {t("settings.mcp.resetToken")}
              </Button>
              <span className="text-xs text-[var(--text-muted)]">{t("settings.mcp.resetTokenHint")}</span>
            </div>
          </div>
        </StackRow>
      )}
      {(error != null || (status.enabled && status.error)) && (
        <GroupError error={error ?? status.error} />
      )}
    </Group>
  );
}
