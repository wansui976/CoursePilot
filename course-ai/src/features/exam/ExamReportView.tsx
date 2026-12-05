import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Target, X } from "lucide-react";
import { ipc, type ExamRecord } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { formatPoints, historyPath, titleCarriesNumber } from "@/lib/mockExam";
import { formatMs } from "@/lib/time";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { Skeleton } from "@/ui/skeleton";

/** 小节标题：衬线，后面一道发丝线拉到边（和课程知识页同一写法）。 */
function Heading({ children }: { children: ReactNode }) {
  return (
    <h2 className="mt-8 flex items-center gap-3 font-[family-name:var(--font-display)] text-base font-semibold text-[var(--text-strong)]">
      <span className="flex-none">{children}</span>
      <span aria-hidden="true" className="h-px flex-1 bg-[var(--border-subtle)]" />
    </h2>
  );
}

function RateBar({ score, max }: { score: number; max: number }) {
  const rate = max > 0 ? Math.max(0, Math.min(1, score / max)) : 0;
  return (
    <span className="ca-exam-bar block w-full" aria-hidden="true">
      <span style={{ width: `${Math.round(rate * 100)}%` }} />
    </span>
  );
}

const percent = (score: number, max: number) => (max > 0 ? Math.round((score / max) * 100) : 0);

/**
 * 试卷分析：总分、各大题、各讲（丢分的题点了回看）、得分率最低的知识点、用时、
 * 「待检查」的题对了几道、错题本的进出、这门课历次模拟的走势。
 */
export function ExamReportView({
  exam,
  attemptId,
  onBack,
  onClose,
  onJump,
  onFollowup,
}: {
  exam: ExamRecord;
  attemptId: string;
  onBack: () => void;
  onClose: () => void;
  onJump: (videoId: string, ms: number) => void;
  onFollowup: (attemptId: string) => void;
}) {
  const { t } = useTranslation();
  const { data: report, isLoading, error, refetch } = useQuery({
    queryKey: qk.mockExamReport(attemptId),
    queryFn: () => ipc.mockExam.report(attemptId),
  });
  const lostLectures = report?.lectures.filter((lecture) => lecture.lost.length > 0) ?? [];
  const history = report?.history ?? [];
  const path = historyPath(history, 320, 72);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="ca-exam-chrome flex flex-none items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-2 sm:px-5">
        <button
          type="button"
          onClick={onBack}
          className="ca-icon-btn ca-touch-44 grid h-8 w-8 flex-none place-items-center"
          aria-label={t("mockExam.backToPaper")}
          title={t("mockExam.backToPaper")}
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <span className="min-w-0 flex-1 truncate font-[family-name:var(--font-display)] text-[15px] font-semibold text-[var(--text-strong)]">
          {t("mockExam.reportTitle", { title: exam.title })}
        </span>
        <button
          type="button"
          onClick={onClose}
          className="ca-icon-btn ca-touch-44 grid h-8 w-8 flex-none place-items-center"
          aria-label={t("mockExam.close")}
          title={t("mockExam.close")}
        >
          <X className="h-4 w-4" />
        </button>
      </header>
      <main className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6">
        <div className="mx-auto w-full max-w-[860px] pb-12">
          {isLoading && <Skeleton className="h-40 w-full" />}
          {error && <ErrorNote error={error} onRetry={() => void refetch()} />}
          {report && (
            <>
              <div className="flex flex-wrap items-end gap-x-10 gap-y-4">
                <div>
                  <p className="text-[12px] text-[var(--text-muted)]">{t("mockExam.scoreLabel")}</p>
                  <p className="ca-exam-stat">
                    {formatPoints(report.score)}
                    <span className="text-[18px] font-normal text-[var(--text-muted)]"> / {formatPoints(report.max)}</span>
                  </p>
                </div>
                <div>
                  <p className="text-[12px] text-[var(--text-muted)]">{t("mockExam.rateLabel")}</p>
                  <p className="ca-exam-stat">{percent(report.score, report.max)}%</p>
                </div>
                <div>
                  <p className="text-[12px] text-[var(--text-muted)]">{t("mockExam.timeLabel")}</p>
                  <p className="ca-exam-stat">
                    {formatMs(report.elapsed_ms)}
                    <span className="text-[18px] font-normal text-[var(--text-muted)]">
                      {" "}
                      / {t("mockExam.minutes", { count: exam.duration_min })}
                    </span>
                  </p>
                </div>
                <div>
                  <p className="text-[12px] text-[var(--text-muted)]">{t("mockExam.answeredLabel")}</p>
                  <p className="ca-exam-stat">
                    {report.answered}
                    <span className="text-[18px] font-normal text-[var(--text-muted)]"> / {report.total_items}</span>
                  </p>
                </div>
              </div>
              {report.unsettled > 0 && (
                <p className="mt-3 text-[13px] text-[var(--text-muted)]">{t("mockExam.unsettled", { count: report.unsettled })}</p>
              )}
              <ul className="mt-4 space-y-1 text-[14px] leading-6 text-[var(--text-normal)]">
                {(report.lapses > 0 || report.won > 0) && (
                  <li>{t("mockExam.mistakeFlow", { lapses: report.lapses, won: report.won })}</li>
                )}
                {report.flagged > 0 && (
                  <li>{t("mockExam.flaggedStat", { flagged: report.flagged, right: report.flagged_right })}</li>
                )}
                {report.slowest.length > 0 && (
                  <li>
                    {t("mockExam.slowest", {
                      items: report.slowest
                        .map((item) => t("mockExam.slowItem", { n: item.number, time: formatMs(item.ms) }))
                        .join("、"),
                    })}
                  </li>
                )}
              </ul>

              <Heading>{t("mockExam.bySection")}</Heading>
              <table className="mt-2 w-full text-[14px]">
                <tbody>
                  {report.sections.map((section) => (
                    <tr key={section.kind} className="border-b border-[var(--border-faint)]">
                      <th scope="row" className="py-2 pr-3 text-left font-normal text-[var(--text-strong)]">
                        {t(`mockExam.kinds.${section.kind}`)}
                      </th>
                      <td className="whitespace-nowrap py-2 pr-3 text-[13px] tabular-nums text-[var(--text-muted)]">
                        {t("mockExam.sectionCorrect", { correct: section.correct, count: section.count })}
                      </td>
                      <td className="w-[40%] py-2 pr-3">
                        <RateBar score={section.score} max={section.max} />
                      </td>
                      <td className="whitespace-nowrap py-2 text-right tabular-nums text-[var(--text-strong)]">
                        {formatPoints(section.score)} / {formatPoints(section.max)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <Heading>{t("mockExam.byLecture")}</Heading>
              {lostLectures.length === 0 ? (
                <p className="mt-2 text-[14px] text-[var(--text-muted)]">{t("mockExam.noLoss")}</p>
              ) : (
                <ul className="mt-1 divide-y divide-[var(--border-faint)]">
                  {report.lectures.map((lecture) => (
                    <li key={lecture.video_id} className="py-3">
                      <div className="flex items-baseline gap-3">
                        <span className="min-w-0 flex-1 truncate font-[family-name:var(--font-display)] text-[15px] font-semibold text-[var(--text-strong)]">
                          {titleCarriesNumber(lecture.title)
                            ? lecture.title
                            : `${t("mockExam.lectureNo", { n: lecture.index })} · ${lecture.title}`}
                        </span>
                        <span className="flex-none text-[13px] tabular-nums text-[var(--text-muted)]">
                          {formatPoints(lecture.score)} / {formatPoints(lecture.max)}
                        </span>
                      </div>
                      <div className="mt-1.5">
                        <RateBar score={lecture.score} max={lecture.max} />
                      </div>
                      {lecture.lost.length > 0 && (
                        <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[13px]">
                          {lecture.lost.map((item) => (
                            <li key={item.key} className="flex items-baseline gap-1.5">
                              <span className="tabular-nums text-[var(--text-normal)]">
                                {t("mockExam.lostItem", { n: item.number, lost: formatPoints(item.lost) })}
                              </span>
                              {item.ms !== null && (
                                <button
                                  type="button"
                                  className="ca-touch-44 tabular-nums text-[var(--accent-text)] hover:underline"
                                  onClick={() => onJump(lecture.video_id, item.ms ?? 0)}
                                  aria-label={t("mockExam.reviewAria", { n: item.number, time: formatMs(item.ms) })}
                                >
                                  {formatMs(item.ms)}
                                </button>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              {report.concepts.length > 0 && (
                <>
                  <Heading>{t("mockExam.byConcept")}</Heading>
                  <ul className="mt-1 divide-y divide-[var(--border-faint)]">
                    {report.concepts.slice(0, 8).map((concept) => (
                      <li key={concept.concept_id} className="flex items-center gap-3 py-2">
                        <span className="min-w-0 flex-1 truncate font-[family-name:var(--font-display)] text-[14px] text-[var(--text-strong)]">
                          {concept.name}
                        </span>
                        <span className="w-[30%] flex-none">
                          <RateBar score={concept.score} max={concept.max} />
                        </span>
                        <span className="w-12 flex-none text-right text-[13px] tabular-nums text-[var(--text-muted)]">
                          {percent(concept.score, concept.max)}%
                        </span>
                      </li>
                    ))}
                  </ul>
                </>
              )}

              {history.length >= 2 && (
                <>
                  <Heading>{t("mockExam.history")}</Heading>
                  <figure className="mt-3">
                    <svg viewBox="0 0 320 72" className="h-[72px] w-full max-w-[480px]" role="img" aria-label={t("mockExam.historyAria", { count: history.length })}>
                      <line x1="4" x2="316" y1="36" y2="36" stroke="var(--border-faint)" strokeDasharray="2 3" />
                      <path d={path} fill="none" stroke="var(--text-muted)" strokeWidth="1.5" strokeLinejoin="round" />
                      {history.map((point, index) => {
                        const x = 4 + (index * 312) / (history.length - 1);
                        const y = 4 + (1 - (point.max > 0 ? point.score / point.max : 0)) * 64;
                        const current = point.attempt_id === attemptId;
                        return (
                          <circle
                            key={point.attempt_id}
                            cx={x}
                            cy={y}
                            r={current ? 3.5 : 2.5}
                            fill={current ? "var(--text-strong)" : "var(--surface-app)"}
                            stroke="var(--text-strong)"
                            strokeWidth="1.2"
                          >
                            <title>{`${point.title} · ${formatPoints(point.score)} / ${formatPoints(point.max)}`}</title>
                          </circle>
                        );
                      })}
                    </svg>
                    <figcaption className="mt-1 text-[12px] text-[var(--text-muted)]">
                      {t("mockExam.historyCaption", {
                        first: percent(history[0].score, history[0].max),
                        last: percent(history[history.length - 1].score, history[history.length - 1].max),
                        count: history.length,
                      })}
                    </figcaption>
                  </figure>
                </>
              )}

              {lostLectures.length > 0 && (
                <div className="mt-10 flex flex-wrap items-center gap-3 border-t border-[var(--border-faint)] pt-6">
                  <p className="min-w-[14em] flex-1 text-[14px] text-[var(--text-normal)]">
                    {t("mockExam.followupHint", { count: lostLectures.length })}
                  </p>
                  <Button type="button" variant="primary" className="ca-touch-44" onClick={() => onFollowup(attemptId)}>
                    <Target className="h-3.5 w-3.5" />
                    {t("mockExam.followup")}
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      </main>
    </div>
  );
}
