import { useTranslation } from "react-i18next";
import type { ExamAnswers, ExamItemGrade, ExamPaper } from "@/lib/ipc";
import { chineseNumber, isBlankAnswer, itemNumbers } from "@/lib/mockExam";

/**
 * 答题卡：每题一格，按大题分组。作答时：答了是中性实底、标了待检查右上角一个小角、正在看的描边；
 * 批完以后：错的、没答的、部分对的红笔描边，等批的虚线。点一格滚到那道题。
 */
export function AnswerSheet({
  paper,
  answers,
  grading,
  current,
  onPick,
}: {
  paper: ExamPaper;
  answers: ExamAnswers;
  grading?: Record<string, ExamItemGrade> | null;
  current?: string | null;
  onPick: (key: string) => void;
}) {
  const { t } = useTranslation();
  const numbers = itemNumbers(paper);
  return (
    <nav aria-label={t("mockExam.answerSheet")} className="space-y-3">
      {paper.sections.map((section, index) => (
        <section key={section.kind}>
          <h3 className="mb-1.5 text-[12px] text-[var(--text-muted)]">
            {t("mockExam.sectionHeading", {
                        no: chineseNumber(index + 1),
                        n: index + 1,
                        name: t(`mockExam.kinds.${section.kind}`),
                      })}
          </h3>
          <div className="ca-exam-card-grid">
            {section.items.map((item) => {
              const answer = answers[item.key];
              const grade = grading?.[item.key];
              const number = numbers.get(item.key) ?? 0;
              const state = grade
                ? t(`mockExam.cellStatus.${grade.status}`)
                : isBlankAnswer(answer)
                  ? t("mockExam.cellUnanswered")
                  : t("mockExam.cellAnswered");
              return (
                <button
                  key={item.key}
                  type="button"
                  className="ca-exam-card-cell"
                  data-answered={!isBlankAnswer(answer) ? "" : undefined}
                  data-flagged={answer?.flagged ? "" : undefined}
                  data-current={current === item.key ? "" : undefined}
                  data-status={grade?.status}
                  aria-current={current === item.key ? "true" : undefined}
                  aria-label={`${t("mockExam.itemLabel", { n: number })} · ${state}${answer?.flagged ? ` · ${t("mockExam.flagged")}` : ""}`}
                  onClick={() => onPick(item.key)}
                >
                  {number}
                </button>
              );
            })}
          </div>
        </section>
      ))}
    </nav>
  );
}
