import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, TriangleAlert } from "lucide-react";
import { Button } from "@/ui/button";
import { Modal } from "@/ui/dialog";
import { errorText } from "@/lib/errors";
import { ErrorNote } from "@/ui/ErrorNote";
import { ipc, type RemoteSyncE2eeStatus } from "@/lib/ipc";
import { FIELD, Group, Row } from "@/features/settings/primitives";

/** 和后端 `crypt::MIN_PASSPHRASE_CHARS` 一致。 */
const MIN_CHARS = 8;

type Mode = "enable" | "unlock" | "change";

/**
 * 多设备同步 → 端到端加密。开了以后同步数据先在本机加密再传上去（`sync/crypt.rs`），
 * 别的设备第一次输一次同步密码。开了不能关。
 *
 * `round` 每同步完一轮变一次：重写旧明文、别的设备开了加密这类变化要重新读状态。
 * `onChange`：在这里设好、输好了密码（「同步大模型配置」要有密钥才开得了）。
 */
export function RemoteSyncE2eeGroup({ round, onChange }: { round: string; onChange?: () => void }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<RemoteSyncE2eeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [mode, setMode] = useState<Mode | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setStatus(await ipc.remoteSync.e2eeStatus());
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, round]);

  if (!status) {
    return error != null ? (
      <Group header={t("settings.remoteSync.e2ee.group")}>
        <ErrorNote className="mx-4 my-3" error={error} onRetry={() => void refresh()} />
      </Group>
    ) : null;
  }

  const on = status.remote === "on" || (status.remote === "unknown" && status.unlocked);
  const locked = status.remote === "on" && !status.unlocked;
  const statusText =
    status.remote === "unknown"
      ? t("settings.remoteSync.e2ee.unknown", { error: errorText(status.error) })
      : status.mismatch
        ? t("settings.remoteSync.e2ee.mismatch")
        : locked
          ? t("settings.remoteSync.e2ee.locked")
          : on
            ? status.sealed
              ? t("settings.remoteSync.e2ee.onSealed")
              : t("settings.remoteSync.e2ee.onSealing")
            : t("settings.remoteSync.e2ee.off");

  return (
    <Group header={t("settings.remoteSync.e2ee.group")} hint={t("settings.remoteSync.e2ee.hint")}>
      <Row
        label={t("settings.remoteSync.e2ee.label")}
        layout="inline"
        tag={on && !locked ? { text: t("settings.remoteSync.e2ee.onTag"), tone: "ok" } : undefined}
        status={statusText}
      >
        {status.remote === "unknown" ? (
          <Button size="sm" variant="outline" disabled={loading} onClick={() => void refresh()}>
            {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {t("settings.remoteSync.e2ee.recheck")}
          </Button>
        ) : locked ? (
          <Button size="sm" variant="primary" onClick={() => setMode("unlock")}>
            {t("settings.remoteSync.e2ee.unlockOpen")}
          </Button>
        ) : on ? (
          <Button size="sm" variant="ghost" onClick={() => setMode("change")}>
            {t("settings.remoteSync.e2ee.changeOpen")}
          </Button>
        ) : (
          <Button size="sm" variant="outline" onClick={() => setMode("enable")}>
            {t("settings.remoteSync.e2ee.enableOpen")}
          </Button>
        )}
      </Row>
      {mode && (
        <PassphraseDialog
          mode={mode}
          onClose={() => setMode(null)}
          onDone={() => {
            setMode(null);
            void refresh();
            onChange?.();
          }}
        />
      )}
    </Group>
  );
}

/** 设同步密码 / 输入同步密码 / 改同步密码：同一个对话框，按模式多一两个输入框。 */
function PassphraseDialog({ mode, onClose, onDone }: { mode: Mode; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const firstRef = useRef<HTMLInputElement>(null);

  // 解开只要一个密码；设 / 改要新密码输两遍。
  const needsCurrent = mode !== "enable";
  const needsNext = mode !== "unlock";
  const problem =
    needsNext && next.length > 0 && [...next].length < MIN_CHARS
      ? t("settings.remoteSync.e2ee.tooShort", { count: MIN_CHARS })
      : needsNext && again.length > 0 && again !== next
        ? t("settings.remoteSync.e2ee.notSame")
        : null;
  const ready = (!needsCurrent || current.length > 0) && (!needsNext || (next.length > 0 && again === next)) && !problem;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (mode === "enable") await ipc.remoteSync.e2eeEnable(next);
      else if (mode === "unlock") await ipc.remoteSync.e2eeUnlock(current);
      else await ipc.remoteSync.e2eeChange(current, next);
      onDone();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const field = (id: string, label: string, value: string, set: (value: string) => void, autoComplete: string, first = false) => (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-[var(--text-strong)]">
        {label}
      </label>
      <input
        id={id}
        ref={first ? firstRef : undefined}
        className={FIELD}
        type="password"
        value={value}
        autoComplete={autoComplete}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        disabled={busy}
        onChange={(event) => set(event.target.value)}
      />
    </div>
  );

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      locked={busy}
      size="sm"
      className="text-left"
      title={t(`settings.remoteSync.e2ee.${mode}Title`)}
      description={t(`settings.remoteSync.e2ee.${mode}Body`)}
      descriptionClassName="mt-2"
      initialFocusRef={firstRef}
    >
      <form className="mt-4 space-y-3" onSubmit={(event) => void submit(event)}>
        {needsCurrent &&
          field(
            "e2ee-current",
            t(mode === "change" ? "settings.remoteSync.e2ee.currentLabel" : "settings.remoteSync.e2ee.passphraseLabel"),
            current,
            setCurrent,
            "current-password",
            true,
          )}
        {needsNext &&
          field(
            "e2ee-next",
            t(mode === "change" ? "settings.remoteSync.e2ee.newLabel" : "settings.remoteSync.e2ee.passphraseLabel"),
            next,
            setNext,
            "new-password",
            !needsCurrent,
          )}
        {needsNext && field("e2ee-again", t("settings.remoteSync.e2ee.againLabel"), again, setAgain, "new-password")}
        {problem && (
          <p role="alert" className="text-xs text-[var(--status-err)]">
            {problem}
          </p>
        )}
        {mode === "enable" && (
          <div className="ca-callout warn">
            <TriangleAlert className="ca-callout-icon" aria-hidden="true" />
            <p className="min-w-0 flex-1">{t("settings.remoteSync.e2ee.enableWarning")}</p>
          </div>
        )}
        {error != null && <ErrorNote error={error} />}
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" size="sm" variant="primary" disabled={!ready || busy}>
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {t(`settings.remoteSync.e2ee.${mode}Submit`)}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
