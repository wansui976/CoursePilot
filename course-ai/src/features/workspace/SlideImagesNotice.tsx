import { useTranslation } from "react-i18next";
import { useOptionalShell } from "@/app/shell";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { useSlideImages, useSlideImagesProgress } from "./useSlideImages";

const BOX =
  "mx-3 mb-2 mt-2 flex flex-none flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-3 py-2 text-xs text-[var(--text-muted)]";

/** 课件是同步来的、图还没在这台设备上时，课件面板上面那一行：取到第几页、取不到是为什么。 */
export function SlideImagesNotice({ videoId }: { videoId: string }) {
  const { t } = useTranslation();
  const shell = useOptionalShell();
  const { data, error, missing, isFetching, refetch } = useSlideImages(videoId);
  const progress = useSlideImagesProgress(videoId, isFetching);
  if (missing === 0) return null;

  // 问过一次、又在重新问网盘时（每同步一轮都会问）不来回换字，等真的下来几页了再写进度。
  if (isFetching && (data || error != null ? (progress?.done ?? 0) > 0 : true)) {
    const total = progress?.total ?? 0;
    const done = progress?.done ?? 0;
    const percent = total > 0 ? Math.round((done / total) * 100) : 0;
    const label = total > 0 ? t("slides.imagesProgress", { done, total }) : t("slides.imagesFetching");
    return (
      <div role="status" className={BOX}>
        <span className="min-w-[14em] flex-1 tabular-nums">{label}</span>
        <span
          role="progressbar"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          className="h-1 w-full overflow-hidden rounded-full bg-[var(--border-subtle)]"
        >
          <span className="ca-fill-ink block h-full rounded-full" style={{ width: `${percent}%` }} />
        </span>
      </div>
    );
  }

  const failure = error ?? data?.captureError ?? null;
  if (failure != null) {
    return <ErrorNote className="mx-3 mb-2 mt-2 flex-none" error={failure} onRetry={() => void refetch()} />;
  }
  const notConnected = data?.cloud === "notConnected";
  return (
    <div role="status" className={BOX}>
      <span className="min-w-[14em] flex-1">
        <span className="text-[var(--text-normal)]">{t("slides.imagesMissing", { count: missing })}</span>
        {t("slides.deckSep")}
        {t(notConnected ? "slides.imagesNotConnected" : "slides.imagesNotUploaded")}
      </span>
      {notConnected && shell ? (
        <Button size="sm" variant="ghost" onClick={() => shell.openSettingsCategory("sync")}>
          {t("slides.imagesConnect")}
        </Button>
      ) : (
        <Button size="sm" variant="ghost" disabled={isFetching} onClick={() => void refetch()}>
          {t("slides.imagesAgain")}
        </Button>
      )}
    </div>
  );
}
