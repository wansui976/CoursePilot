import { useTranslation } from "react-i18next";
import { daysUntil, useExam } from "@/stores/exam";

/**
 * 课桌右栏的一块小黑板：粉笔写「距期末 · 23 天」。数字每天换（按天做 key，换的时候重写一遍），
 * 底下留一道擦过的粉笔印。考试当天写「今天期末」，过了就不摆；没设日期也不摆。
 */
export function ExamCountdown({ now }: { now: Date }) {
  const { t } = useTranslation();
  const name = useExam((state) => state.name);
  const date = useExam((state) => state.date);
  if (!date) return null;
  const days = daysUntil(date, now);
  if (days < 0) return null;
  const exam = name.trim() || t("desk.examDefault");
  return (
    <section className="ca-exam-board" aria-label={days === 0 ? t("desk.examToday", { exam }) : t("desk.examIn", { exam, count: days })}>
      {days === 0 ? (
        <p className="ca-exam-today" aria-hidden="true">
          {t("desk.examToday", { exam })}
        </p>
      ) : (
        <p className="ca-exam-line" aria-hidden="true">
          <span className="ca-exam-name">{t("desk.examUntil", { exam })}</span>
          <span key={days} className="ca-exam-days">
            {days}
          </span>
          <span className="ca-exam-unit">{t("desk.examDays")}</span>
        </p>
      )}
    </section>
  );
}
