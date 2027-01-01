import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Button } from "@/ui/button";
import { Switch } from "@/ui/switch";
import { humanizeError } from "@/lib/errors";
import type { UpdateCheck } from "@/lib/ipc/types";
import {
  checkForUpdate,
  readAutoCheck,
  RELEASES_URL,
  useRunningVersion,
  writeAutoCheck,
} from "@/lib/updateCheck";
import { DiagnosticsDialog } from "@/features/settings/DiagnosticsDialog";
import { Group, Row } from "@/features/settings/primitives";
import { useTours } from "@/stores/tours";

const SPONSOR_URL = "https://afdian.com/a/wansui976";
const QQ_GROUP = "1141308067";

type CheckState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "done"; result: UpdateCheck }
  | { kind: "failed"; error: unknown };

/** 关于：当前版本、手动检查更新、自动检查的开关、新手引导、诊断信息、爱发电链接和 QQ 交流群。 */
export function AboutSection() {
  const { t, i18n } = useTranslation();
  const running = useRunningVersion();
  const [auto, setAuto] = useState(() => readAutoCheck());
  const [check, setCheck] = useState<CheckState>({ kind: "idle" });
  const resetTours = useTours((s) => s.resetAll);
  const [toursReset, setToursReset] = useState(false);
  const [diagnosing, setDiagnosing] = useState(false);
  const [qqCopied, setQqCopied] = useState(false);

  async function checkNow() {
    setCheck({ kind: "checking" });
    try {
      setCheck({ kind: "done", result: await checkForUpdate() });
    } catch (error) {
      setCheck({ kind: "failed", error });
    }
  }

  async function copyQqGroup() {
    try {
      await navigator.clipboard.writeText(QQ_GROUP);
      setQqCopied(true);
    } catch {
      // 剪贴板不让写：群号就在这一行，选中复制即可。
    }
  }

  const link = (label: string, url: string) => (
    <button
      type="button"
      className="font-medium text-[var(--accent)] underline-offset-2 hover:underline"
      onClick={() => void openUrl(url)}
    >
      {label}
    </button>
  );

  let status: ReactNode = null;
  if (check.kind === "done" && check.result.newer) {
    status = (
      <>
        {t("settings.about.available", { version: check.result.latest })}{" "}
        {link(t("settings.about.view"), check.result.url)}
      </>
    );
  } else if (check.kind === "done") {
    status = t("settings.about.upToDate");
  } else if (check.kind === "failed") {
    // 查不到就给发布页，让用户用浏览器自己去看；原始报错留在悬停提示里，方便反馈。
    status = (
      <>
        <span title={check.error instanceof Error ? check.error.message : String(check.error)}>
          {t("settings.about.failed", { error: humanizeError(check.error, i18n.language) })}
        </span>{" "}
        {link(t("settings.about.releases"), RELEASES_URL)}
      </>
    );
  }

  return (
    <Group header={t("settings.about.title")}>
      <Row label={t("settings.about.version")} layout="inline">
        <span className="ca-t-sm tabular-nums text-[var(--text-muted)]">{running ?? "…"}</span>
      </Row>
      <Row label={t("settings.about.update")} status={status} layout="inline">
        <Button
          size="sm"
          disabled={check.kind === "checking"}
          onClick={() => void checkNow()}
        >
          {check.kind === "checking" ? t("settings.about.checking") : t("settings.about.check")}
        </Button>
      </Row>
      <Row
        label={t("settings.about.autoCheck")}
        hint={t("settings.about.autoCheckHint")}
        htmlFor="update-auto-check"
        layout="inline"
      >
        <Switch
          id="update-auto-check"
          aria-label={t("settings.about.autoCheck")}
          checked={auto}
          onCheckedChange={(next) => {
            writeAutoCheck(next);
            setAuto(next);
          }}
        />
      </Row>
      <Row
        label={t("settings.about.tour")}
        hint={t("settings.about.tourHint")}
        status={toursReset ? t("settings.about.tourResetDone") : undefined}
        layout="inline"
      >
        <Button
          size="sm"
          disabled={toursReset}
          onClick={() => {
            resetTours();
            setToursReset(true);
          }}
        >
          {t("settings.about.tourReset")}
        </Button>
      </Row>
      <Row
        label={t("settings.about.diagnostics")}
        hint={t("settings.about.diagnosticsHint")}
        layout="inline"
      >
        <Button size="sm" onClick={() => setDiagnosing(true)}>
          {t("settings.about.diagnosticsOpen")}
        </Button>
      </Row>
      {diagnosing && <DiagnosticsDialog onClose={() => setDiagnosing(false)} />}
      <Row
        label={t("settings.about.sponsor")}
        hint={t("settings.about.sponsorHint")}
        layout="inline"
      >
        <Button size="sm" onClick={() => void openUrl(SPONSOR_URL)}>
          {t("settings.about.sponsorOpen")}
        </Button>
      </Row>
      <Row
        label={t("settings.about.qqGroup")}
        hint={t("settings.about.qqGroupHint")}
        layout="inline"
      >
        <div className="flex items-center gap-2">
          <span className="ca-t-sm select-all tabular-nums text-[var(--text-strong)]">
            {QQ_GROUP}
          </span>
          <Button size="sm" onClick={() => void copyQqGroup()}>
            {qqCopied ? t("settings.about.qqGroupCopied") : t("settings.about.qqGroupCopy")}
          </Button>
        </div>
      </Row>
    </Group>
  );
}
