import { CalendarClock } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ConceptMastery } from "@/lib/ipc";
import { evidenceParts } from "@/lib/collection";

/**
 * 知识点展开后的「掌握度」：一个衬线大数字、依据够不够，以及凭的是什么
 * （复习、做题、复述、隔天再考各几次）。没有依据时直说没有，不给数字。
 */
export function MasteryNote({ info }: { info: ConceptMastery | undefined }) {
  const { t, i18n } = useTranslation();
  const percent = info?.mastery != null ? Math.round(info.mastery * 100) : null;
  const parts = info ? evidenceParts(info, t) : [];
  return (
    <div className="mt-3 border-t border-[var(--border-subtle)] pt-2.5">
      <p className="text-xs font-medium text-[var(--text-faint)]">{t("mastery.label")}</p>
      {percent != null && info?.confidence ? (
        <>
          <p className="mt-0.5 flex items-baseline gap-2">
            <span className="font-[family-name:var(--font-display)] text-xl tabular-nums text-[var(--text-strong)]">
              {percent}%
            </span>
            <span className="text-xs text-[var(--text-muted)]">{t(`mastery.confidence.${info.confidence}`)}</span>
          </p>
          {parts.length > 0 && (
            // 一类依据一整块：窄屏只在两类之间换行，不把「讲清 1 次」拆成两行。
            <p className="mt-0.5 text-xs leading-5 tabular-nums text-[var(--text-muted)]">
              {parts.map((part, index) => (
                <span key={part}>
                  {index > 0 && " · "}
                  <span className="inline-block">{part}</span>
                </span>
              ))}
            </p>
          )}
          <p className="mt-0.5 text-xs leading-5 text-[var(--text-faint)]">{t("mastery.hint")}</p>
        </>
      ) : (
        <p className="mt-1 text-xs leading-5 text-[var(--text-muted)]">{t("mastery.none")}</p>
      )}
      {info?.retest_due_at != null && (
        <p className="mt-1 flex items-center gap-1.5 text-xs leading-5 text-[var(--text-muted)]">
          <CalendarClock className="h-3.5 w-3.5 flex-none" aria-hidden="true" />
          {t("mastery.retestPending", {
            date: new Date(info.retest_due_at).toLocaleDateString(i18n.language, {
              month: "long",
              day: "numeric",
            }),
          })}
        </p>
      )}
    </div>
  );
}
