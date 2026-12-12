import { ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";

const STEPS = ["open", "devtools", "filter", "copy", "userId"] as const;

/**
 * 「小鹅通的课怎么导入？」：小鹅通课程页要登录、视频是加密的 m3u8，只能从浏览器里拿到直链。
 * 用户贴的是课程页链接时自动展开，并在最上面说明为什么这个链接不行。
 */
export function XiaoeImportGuide({ pageLink }: { pageLink: boolean }) {
  const { t } = useTranslation();
  const devtoolsKey = /Mac|iPhone|iPad/i.test(typeof navigator === "undefined" ? "" : navigator.userAgent)
    ? "⌥⌘I"
    : "F12";
  return (
    <details
      // 贴的是课程页链接：直接展开步骤；否则只是一行可以点开的提示。
      open={pageLink || undefined}
      className="group rounded-[var(--r-md)] border border-[var(--border-faint)] bg-[var(--surface-card)]"
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2.5 text-[length:var(--fs-sm)] text-[var(--text-normal)] [&::-webkit-details-marker]:hidden">
        <ChevronRight
          aria-hidden="true"
          className="h-3.5 w-3.5 flex-none text-[var(--text-muted)] transition-transform group-open:rotate-90"
        />
        {t("xiaoeGuide.title")}
      </summary>
      <div className="border-t border-[var(--border-faint)] px-3 pb-3 pt-2.5 text-[length:var(--fs-sm)] leading-relaxed text-[var(--text-normal)]">
        {pageLink && (
          <p role="status" className="mb-2.5 text-[var(--text-strong)]">
            {t("xiaoeGuide.pageLink")}
          </p>
        )}
        <ol className="space-y-2">
          {STEPS.map((step, index) => (
            <li key={step} className="flex gap-2.5">
              <span
                aria-hidden="true"
                className="mt-px grid h-5 w-5 flex-none place-items-center rounded-full bg-[var(--surface-card-active)] font-[family-name:var(--font-mono)] text-[length:var(--fs-2xs)] text-[var(--text-muted)]"
              >
                {index + 1}
              </span>
              <span className="min-w-0">
                {t(`xiaoeGuide.steps.${step}`, { key: devtoolsKey })}
                {step === "devtools" && (
                  <>
                    {" "}
                    <kbd className="ca-kbd">{devtoolsKey}</kbd>
                  </>
                )}
              </span>
            </li>
          ))}
        </ol>
        <p className="mt-2.5 text-xs text-[var(--text-muted)]">{t("xiaoeGuide.note")}</p>
      </div>
    </details>
  );
}
