import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { Button } from "@/ui/button";
import { humanizeError } from "@/lib/errors";
import { ipc } from "@/lib/ipc";
import { formatRelativeTime } from "@/lib/time";
import type { SrsOptimizeOutcome, SrsParamsInfo } from "@/lib/ipc";
import { Group, GroupError, GroupLoading, Row, SavedBadge } from "@/features/settings/primitives";
import { useFlagSetting } from "@/features/settings/useFlagSetting";
import { Switch } from "@/ui/switch";

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/**
 * 复习排期（FSRS-6）的记忆参数：默认用官方参数，攒够复习记录后可以按自己的记性训练一组。
 * 训练出来的不比现在准就不换；换上以后所有卡按新参数重排，参数随多设备同步。
 */
export function ReviewScheduleGroup() {
  const { t, i18n } = useTranslation();
  const [info, setInfo] = useState<SrsParamsInfo | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [busy, setBusy] = useState<"train" | "reset" | null>(null);
  const [status, setStatus] = useState<{ text: string; error: boolean }>({ text: "", error: false });

  const refresh = useCallback(async () => {
    try {
      setInfo(await ipc.srs.paramsInfo());
      setLoadError(null);
    } catch (error) {
      setLoadError(error);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  function describe(outcome: SrsOptimizeOutcome): string {
    switch (outcome.kind) {
      case "notEnough":
        return t("settings.reviewSchedule.notEnough", {
          count: Math.max(0, outcome.minItems - outcome.availableItems),
        });
      case "alreadyOptimal":
        return t("settings.reviewSchedule.alreadyOptimal");
      case "updated":
        return t("settings.reviewSchedule.updated", {
          before: percent(outcome.previousRmse),
          after: percent(outcome.rmse),
        });
    }
  }

  async function train() {
    setBusy("train");
    setStatus({ text: "", error: false });
    try {
      const outcome = await ipc.srs.optimize();
      setStatus({ text: describe(outcome), error: false });
      await refresh();
    } catch (error) {
      setStatus({ text: t("settings.reviewSchedule.failed", { error: humanizeError(error, i18n.language) }), error: true });
    } finally {
      setBusy(null);
    }
  }

  async function reset() {
    setBusy("reset");
    setStatus({ text: "", error: false });
    try {
      await ipc.srs.resetParams();
      setStatus({ text: t("settings.reviewSchedule.resetDone"), error: false });
      await refresh();
    } catch (error) {
      setStatus({ text: humanizeError(error, i18n.language), error: true });
    } finally {
      setBusy(null);
    }
  }

  const missing = info ? Math.max(0, info.minItems - info.availableItems) : 0;
  const statusLine = !info
    ? undefined
    : info.trained
      ? [
          t("settings.reviewSchedule.trainedOn", {
            count: info.reviewCount,
            reviews: info.reviewCount.toLocaleString(i18n.language),
          }),
          info.trainedAt != null ? formatRelativeTime(info.trainedAt, Date.now(), i18n.language) : null,
          info.rmse != null && info.previousRmse != null
            ? t("settings.reviewSchedule.error", { before: percent(info.previousRmse), after: percent(info.rmse) })
            : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : missing > 0
        ? t("settings.reviewSchedule.defaultNeedMore", { count: missing })
        : t("settings.reviewSchedule.defaultReady", {
            count: info.availableItems,
            items: info.availableItems.toLocaleString(i18n.language),
          });

  return (
    <Group
      header={t("settings.reviewSchedule.title")}
      hint={t("settings.reviewSchedule.hint")}
      footnote={<SavedBadge text={status.text} isError={status.error} />}
    >
      {!info ? (
        loadError != null ? (
          <GroupError error={loadError} onRetry={() => void refresh()} />
        ) : (
          <GroupLoading lines={2} />
        )
      ) : (
        <Row
          label={t("settings.reviewSchedule.params")}
          status={statusLine}
          tag={
            info.trained
              ? { text: t("settings.reviewSchedule.tagTrained"), tone: "ok" }
              : { text: t("settings.reviewSchedule.tagDefault") }
          }
        >
          <div className="flex flex-wrap items-center justify-end gap-2">
            {info.trained && (
              <Button size="sm" variant="ghost" disabled={busy != null} onClick={() => void reset()}>
                {busy === "reset" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {t("settings.reviewSchedule.reset")}
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={busy != null || missing > 0}
              onClick={() => void train()}
            >
              {busy === "train" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {busy === "train" ? t("settings.reviewSchedule.training") : t("settings.reviewSchedule.train")}
            </Button>
          </div>
        </Row>
      )}
      <VariantRow />
    </Group>
  );
}

/** 错题连对三次后要不要再做对一道变式题才算赢回来（后端 `commands/mistake_variants.rs` 的 SETTING）。 */
function VariantRow() {
  const { t } = useTranslation();
  const { on, error, toggle } = useFlagSetting("mistake_variant");
  return (
    <Row
      label={t("settings.reviewSchedule.variant")}
      hint={t("settings.reviewSchedule.variantHint")}
      status={error ?? undefined}
      htmlFor="mistake-variant"
      layout="inline"
    >
      <Switch
        id="mistake-variant"
        aria-label={t("settings.reviewSchedule.variant")}
        checked={on}
        onCheckedChange={(next) => void toggle(next)}
      />
    </Row>
  );
}
