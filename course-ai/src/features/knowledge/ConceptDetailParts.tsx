import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react";
import type { CourseConcept } from "@/lib/ipc";
import { formatMs } from "@/lib/time";
import { displayTitle } from "@/lib/videoTitle";
import { VideoCover } from "@/features/library/VideoCover";
import { highlightQuery } from "./conceptSearch";
import type { WeakPrerequisite } from "./conceptRoute";

/* 展开的知识点里的两节：学习先后、字幕出处。 */

const SOURCE_PREVIEW_LIMIT = 3;

/** 展开的知识点里「学习先后」一节：先要懂的、学完能接着学的，点了跳到那个知识点。 */
export function ConceptRouteLinks({
  needs,
  unlocks,
  nameOf,
  weak,
  onOpen,
}: {
  needs: string[];
  unlocks: string[];
  nameOf: (id: string) => string;
  weak: WeakPrerequisite | null;
  onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  const chips = (ids: string[]) =>
    ids.map((id) => (
      <button key={id} type="button" onClick={() => onOpen(id)} title={nameOf(id)} className="ca-kn-chip">
        <span className="truncate">{nameOf(id)}</span>
      </button>
    ));
  return (
    <div className="mt-3 border-t border-[var(--border-subtle)] pt-2.5">
      <p className="mb-1.5 text-xs font-medium text-[var(--text-faint)]">{t("concepts.route.label")}</p>
      <dl className="space-y-1.5 text-xs">
        {needs.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <dt className="mr-0.5 text-[var(--text-muted)]">{t("concepts.route.needs")}</dt>
            <dd className="contents">{chips(needs)}</dd>
          </div>
        )}
        {unlocks.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <dt className="mr-0.5 text-[var(--text-muted)]">{t("concepts.route.unlocks")}</dt>
            <dd className="contents">{chips(unlocks)}</dd>
          </div>
        )}
      </dl>
      {weak && (
        <p className="mt-2 text-xs leading-5 text-[var(--text-normal)]">
          {weak.kind === "mistakes"
            ? t("concepts.route.weakMistakes", { name: nameOf(weak.id), count: weak.count })
            : t("concepts.route.weakRecall", { name: nameOf(weak.id), percent: weak.percent })}
        </p>
      )}
    </div>
  );
}

export function ConceptSources({
  concept,
  query,
  onJump,
}: {
  concept: CourseConcept;
  query: string;
  onJump: (videoId: string, startMs: number) => void;
}) {
  const { t } = useTranslation();
  const [showAll, setShowAll] = useState(false);
  const sourceListId = `concept-sources-${concept.id}`;
  const hasMore = concept.occurrences.length > SOURCE_PREVIEW_LIMIT;
  const occurrences = showAll
    ? concept.occurrences
    : concept.occurrences.slice(0, SOURCE_PREVIEW_LIMIT);

  return (
    <div className="mt-3 border-t border-[var(--border-subtle)] pt-2.5">
      <p className="mb-1 text-xs font-medium text-[var(--text-faint)]">{t("concepts.subtitleEvidence")}</p>
      <ul id={sourceListId} className="divide-y divide-[var(--border-subtle)]">
        {occurrences.map((occurrence) => {
          const sourceKey = `${occurrence.video_id}-${occurrence.start_ms}`;
          const excerpt = occurrence.excerpt?.trim() || null;
          const excerptId = excerpt ? `${sourceListId}-${sourceKey}-excerpt` : undefined;
          return (
            <li key={sourceKey}>
              <button
                type="button"
                onClick={() => onJump(occurrence.video_id, occurrence.start_ms)}
                aria-label={t("concepts.reviewSource", { title: displayTitle(occurrence.video_title), time: formatMs(occurrence.start_ms) })}
                aria-describedby={excerptId}
                className="ca-touch-44 min-h-11 w-full px-1 py-2 text-left transition-colors hover:bg-[var(--surface-card-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
              >
                <span className="flex min-w-0 items-start gap-2.5">
                  <VideoCover
                    videoId={occurrence.video_id}
                    className="mt-0.5 h-9 w-16 flex-none rounded-md"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-center gap-2 text-xs">
                      <span className="min-w-0 flex-1 truncate font-medium text-[var(--text-normal)]">
                        {highlightQuery(displayTitle(occurrence.video_title), query)}
                      </span>
                      <span className="flex-none rounded bg-[var(--accent-weak)] px-1.5 py-0.5 font-mono ca-t-2xs font-medium tabular-nums text-[var(--accent-text)]">
                        {formatMs(occurrence.start_ms)}
                      </span>
                    </span>
                    {excerpt && (
                      <span
                        id={excerptId}
                        className="mt-1 block line-clamp-2 text-xs leading-5 text-[var(--text-muted)]"
                      >
                        {highlightQuery(excerpt, query)}
                      </span>
                    )}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {hasMore && (
        <button
          type="button"
          onClick={() => setShowAll((value) => !value)}
          aria-expanded={showAll}
          aria-controls={sourceListId}
          className="ca-touch-44 mt-1 inline-flex min-h-11 items-center gap-1 text-xs font-medium text-[var(--text-muted)] underline-offset-[3px] hover:text-[var(--text-strong)] hover:underline transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <ChevronDown
            aria-hidden="true"
            className={`h-3.5 w-3.5 transition-transform ${showAll ? "rotate-180" : ""}`}
          />
          {showAll
            ? t("concepts.collapseSource")
            : t("concepts.expandSource", { count: concept.occurrences.length - SOURCE_PREVIEW_LIMIT })}
        </button>
      )}
    </div>
  );
}
