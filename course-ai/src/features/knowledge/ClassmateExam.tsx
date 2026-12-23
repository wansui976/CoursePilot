import { Fragment, useEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { WritingPencil } from "@/features/assistant/WritingPencil";
import { OutcomeMark } from "@/features/study/OutcomeMark";
import { correctAnswer, givenAnswer, sanitizeQuestion } from "@/lib/quizGrade";
import type { ExamAnswer } from "@/lib/types";
import { MathText } from "@/ui/MathText";

/**
 * 同学去考试：讲完让它拿听来的做两道题。每道写它答了什么、照的是哪句话、正确答案；
 * 没听过的空着，看得出是哪儿没讲到。只写发生了什么，不给分数、不评价用户。
 */
export function ClassmateExam({
  answers,
  jump,
}: {
  /** 没有就是还在做。 */
  answers: ExamAnswer[] | null;
  /** 「回看 xx:xx」那个链接，和漏掉的要点同一个。 */
  jump: (videoId: string, ms: number) => ReactNode;
}) {
  const { t } = useTranslation();
  const sectionRef = useRef<HTMLElement>(null);
  // 点的时候它在做，答完了这一节才长出来：露到眼前。翻以前的结果时不动。
  const waited = useRef(answers === null);
  useEffect(() => {
    if (waited.current) sectionRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [answers]);

  const right = answers?.filter((answer) => answer.outcome === "correct").length ?? 0;
  return (
    <section ref={sectionRef} aria-label={t("feynman.teach.exam.title")}>
      <h3 className="ca-kn-topic">{t("feynman.teach.exam.title")}</h3>
      {answers === null ? (
        <p role="status" className="mt-2 flex items-center gap-2 text-sm text-[var(--text-muted)]">
          <WritingPencil />
          {t("feynman.teach.exam.sitting")}
        </p>
      ) : (
        <>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            {t("feynman.teach.exam.tally", { total: answers.length, right })}
          </p>
          <ol className="divide-y divide-[var(--border-faint)]">
            {answers.map((answer, index) => (
              <ExamItem key={index} n={index + 1} answer={answer} jump={jump} />
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

function ExamItem({
  n,
  answer,
  jump,
}: {
  n: number;
  answer: ExamAnswer;
  jump: (videoId: string, ms: number) => ReactNode;
}) {
  const { t } = useTranslation();
  const question = sanitizeQuestion(answer.question);
  if (!question) return null;
  const untaught = answer.outcome === "untaught";
  const answered = givenAnswer(question, { picked: answer.picked, judged: answer.judged ?? undefined }, t);
  const wrong = answer.outcome !== "correct";
  const rows: [string, string | null | undefined | false][] = [
    [t("feynman.teach.exam.answered"), untaught ? t("feynman.teach.exam.untaught") : answered],
    [t("feynman.teach.exam.thought"), answer.say],
    [
      t("feynman.teach.exam.basis"),
      answer.basis &&
        t(answer.source === "slip" ? "feynman.teach.exam.fromSlip" : "feynman.teach.exam.fromMe", {
          quote: answer.basis,
          interpolation: { escapeValue: false },
        }),
    ],
    [t("mockExam.rightAnswer"), wrong && correctAnswer(question, t)],
    [t("mockExam.explanation"), wrong && question.explanation],
  ];
  return (
    <li className="space-y-1.5 py-3">
      <div className="flex items-start gap-2">
        <span className="ca-kn-step !w-4">{n}</span>
        <div className="ca-name min-w-0 flex-1 !leading-6">
          <MathText text={question.stem} />
        </div>
        <OutcomeMark outcome={untaught ? "blank" : wrong ? "wrong" : "correct"} />
      </div>
      <dl className="ml-6 grid grid-cols-[4.5em_1fr] gap-x-3 gap-y-0.5 text-xs leading-5">
        {rows.map(
          ([label, text]) =>
            text && (
              <Fragment key={label}>
                <dt className="text-[var(--text-muted)]">{label}</dt>
                <dd className="min-w-0 text-[var(--text-normal)]">
                  <MathText text={text} />
                </dd>
              </Fragment>
            ),
        )}
      </dl>
      {wrong && question.ref_ms != null && <div className="ml-6">{jump(answer.video_id, question.ref_ms)}</div>}
    </li>
  );
}
