import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Loader2 } from "lucide-react";
import { ipc } from "@/lib/ipc";
import { isMobile, shareFile } from "@/lib/mobileFiles";
import {
  FORECAST_DAYS,
  buildStudyCalendar,
  countStudyEvents,
  localDayBoundaries,
  type CalendarExam,
} from "@/lib/studyCalendar";
import { Modal } from "@/ui/dialog";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { Switch } from "@/ui/switch";
import { qk } from "@/lib/queryKeys";

/**
 * 「考试倒数」的「导出到日历」：选要不要考试日和考前安排、要不要接下来两周每天的复习卡数，
 * 拼成 .ics。桌面先选存哪儿、导完说一句怎么加进日历；手机写进应用目录交给系统分享（直接选「日历」）。
 */
export function CalendarExportDialog({
  exams,
  today,
  onClose,
}: {
  exams: CalendarExam[];
  today: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const upcoming = useMemo(() => exams.filter((exam) => exam.date >= today), [exams, today]);
  const [includeExams, setIncludeExams] = useState(upcoming.length > 0);
  const [includeCards, setIncludeCards] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [savedFile, setSavedFile] = useState<string | null>(null);

  const forecastQuery = useQuery({
    queryKey: qk.srs.reviewForecast(today),
    queryFn: () => ipc.srs.reviewForecast(localDayBoundaries(today, FORECAST_DAYS)),
  });
  const forecast = forecastQuery.data ?? null;
  const cardDays = forecast?.filter((day) => day.total > 0).length ?? 0;

  const input = {
    today,
    exams: includeExams ? upcoming : [],
    forecast: includeCards ? forecast : null,
    t,
  };
  const count = countStudyEvents(input);

  const exportCalendar = async () => {
    setBusy(true);
    setError(null);
    try {
      const ics = buildStudyCalendar({ ...input, now: new Date() });
      const fileName = t("calendarExport.fileName");
      if (isMobile()) {
        const path = await ipc.export.calendar(ics, fileName);
        await shareFile(path, "text/calendar");
        onClose();
        return;
      }
      const dest = await saveDialog({
        defaultPath: `${fileName}.ics`,
        filters: [{ name: t("calendarExport.filterName"), extensions: ["ics"] }],
      });
      if (!dest) return;
      const path = await ipc.export.calendar(ics, fileName, dest);
      setSavedFile(path.split(/[\\/]/).pop() || `${fileName}.ics`);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      locked={busy}
      title={t("calendarExport.title")}
      description={savedFile ? undefined : t("calendarExport.description")}
    >
      {savedFile ? (
        <>
          <p role="status" className="text-sm leading-relaxed text-[var(--text-normal)]">
            {t("calendarExport.done", { file: savedFile })}
          </p>
          <div className="mt-5 flex justify-end">
            <Button type="button" variant="primary" size="sm" onClick={onClose}>
              {t("calendarExport.ok")}
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className="mt-4 space-y-2">
            <OptionRow
              label={t("calendarExport.exams")}
              hint={
                upcoming.length > 0
                  ? t("calendarExport.examsHint", { count: upcoming.length })
                  : t("calendarExport.examsNone")
              }
              checked={includeExams}
              disabled={upcoming.length === 0}
              onChange={setIncludeExams}
            />
            <OptionRow
              label={t("calendarExport.cards")}
              hint={
                forecastQuery.isLoading
                  ? t("common.loading")
                  : cardDays > 0
                    ? t("calendarExport.cardsHint", { days: FORECAST_DAYS })
                    : t("calendarExport.cardsNone", { days: FORECAST_DAYS })
              }
              checked={includeCards}
              disabled={!forecastQuery.isLoading && cardDays === 0}
              onChange={setIncludeCards}
            />
          </div>
          <p className="ca-t-2xs mt-3 leading-relaxed text-[var(--text-faint)]">{t("calendarExport.snapshot")}</p>
          {forecastQuery.error != null && <ErrorNote className="mt-3" error={forecastQuery.error} />}
          {error != null && <ErrorNote className="mt-3" error={error} />}
          <div className="mt-5 flex items-center justify-end gap-2">
            <span className="mr-auto text-xs text-[var(--text-muted)] [font-variant-numeric:tabular-nums]">
              {t("calendarExport.count", { count })}
            </span>
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={busy || count === 0 || forecastQuery.isLoading}
              onClick={() => void exportCalendar()}
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {busy ? t("calendarExport.exporting") : t("calendarExport.export")}
            </Button>
          </div>
        </>
      )}
    </Modal>
  );
}

function OptionRow({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg bg-[var(--surface-card-hover)] px-3 py-2.5">
      <span className="min-w-0">
        <span className={`block text-sm ${disabled ? "text-[var(--text-faint)]" : "text-[var(--text-strong)]"}`}>
          {label}
        </span>
        <span className="ca-t-2xs block text-[var(--text-faint)]">{hint}</span>
      </span>
      <Switch checked={checked && !disabled} disabled={disabled} onCheckedChange={onChange} aria-label={label} />
    </div>
  );
}
