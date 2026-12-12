import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ipc, type CalibrationRow } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";

/**
 * 「把握和实际」：练习题答前标的三档把握，各自答对了几成。每档一行，一道细条画答对的比例，
 * 数字写在旁边；只写事实（猜对几次、有把握却没答对几次），不合成分数。一题都没标过把握就不显示。
 */
export function QuizCalibration({ courseId = null }: { courseId?: string | null }) {
  const { t } = useTranslation();
  const { data } = useQuery({
    queryKey: qk.srs.quizCalibration(courseId),
    queryFn: () => ipc.srs.quizCalibration(courseId),
  });
  const rows = (data ?? []).filter((row) => row.answered > 0);
  if (rows.length === 0) return null;

  const of = (level: CalibrationRow["confidence"]) => rows.find((row) => row.confidence === level);
  const sure = of("sure");
  const guess = of("guess");
  const notes: string[] = [];
  const sureMissed = sure ? sure.answered - sure.correct : 0;
  if (sureMissed > 0) notes.push(t("dashboard.calibration.sureMissed", { count: sureMissed }));
  if (guess && guess.correct > 0) {
    notes.push(t("dashboard.calibration.guessedRight", { count: guess.correct }));
  }

  return (
    <section aria-labelledby="dashboard-calibration-title">
      <div className="ca-section-head">
        <h2 id="dashboard-calibration-title">{t("dashboard.calibration.title")}</h2>
      </div>
      <ul className="divide-y divide-[var(--border-faint)] border-b border-[var(--border-faint)]">
        {rows.map((row) => {
          const share = row.correct / row.answered;
          const label = t(`quiz.confidence.${row.confidence}`);
          const value = t("dashboard.calibration.rate", {
            correct: row.correct,
            answered: row.answered,
            percent: Math.round(share * 100),
          });
          const partial =
            row.partial > 0 ? t("dashboard.calibration.partial", { count: row.partial }) : "";
          return (
            <li
              key={row.confidence}
              className="flex items-center gap-3 py-2.5"
              title={`${label} · ${value}${partial}`}
            >
              <span className="w-16 flex-none text-sm text-[var(--text-normal)]">{label}</span>
              <span
                aria-hidden="true"
                className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--surface-card-active)]"
              >
                <span
                  className="block h-full rounded-full bg-[var(--text-muted)]"
                  style={{ width: `${share * 100}%` }}
                />
              </span>
              <span className="w-28 flex-none text-right text-xs tabular-nums text-[var(--text-muted)]">
                {value}
              </span>
            </li>
          );
        })}
      </ul>
      {notes.length > 0 && (
        <p className="mt-2 text-xs leading-5 text-[var(--text-muted)]">{notes.join(" · ")}</p>
      )}
    </section>
  );
}
