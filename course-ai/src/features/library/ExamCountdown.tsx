import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ipc } from "@/lib/ipc";
import { EXAM_PLANS_KEY, EXAM_PLANS_QUERY, daysBetween, localDateOf, parseExamPlans } from "@/lib/examPlan";

/**
 * 课桌右栏的一块小黑板：粉笔写「距期中考试 · 23 天」。考试日和学习面板的「考试倒数」是同一份
 * （设置表里的 exam_plans），这里只挑最近一场还没考的。数字每天换（按天做 key，换的时候重写一遍），
 * 底下留一道擦过的粉笔印。考试当天写「今天期中考试」，都考完了或没设就不摆。
 */
export function ExamCountdown({ now }: { now: Date }) {
  const { t } = useTranslation();
  const { data: plans = [] } = useQuery({
    queryKey: EXAM_PLANS_QUERY,
    queryFn: async () => parseExamPlans(await ipc.settings.get(EXAM_PLANS_KEY)),
  });
  const today = localDateOf(now);
  // parseExamPlans 已按日期排好：第一场没过去的就是最近的。
  const next = plans.find((plan) => daysBetween(today, plan.date) >= 0);
  if (!next) return null;
  const days = daysBetween(today, next.date);
  const exam = next.name.trim() || t("desk.examDefault");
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
