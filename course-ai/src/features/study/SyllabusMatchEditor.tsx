import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQueries, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { ipc, type CourseConcept, type SyllabusConcept, type SyllabusEntry } from "@/lib/ipc";
import { conceptIds } from "@/lib/syllabus";
import { rankByName } from "@/lib/nameMatch";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";

type Candidate = CourseConcept & { courseId: string };

function namesOf(concept: CourseConcept): string[] {
  return [concept.name, ...(concept.aliases ?? [])];
}

/** 几门课的知识点合成一列；后面的课里和前面重名的不再列（选哪个都算同一个）。 */
function mergeConcepts(lists: { courseId: string; concepts: CourseConcept[] }[]): Candidate[] {
  const seen = new Set<string>();
  const key = (name: string) => name.trim().toLowerCase();
  return lists.flatMap(({ courseId, concepts }) => {
    const fresh = concepts.filter((concept) => !seen.has(key(concept.name)));
    for (const name of concepts.flatMap(namesOf)) seen.add(key(name));
    return fresh.map((concept) => ({ ...concept, courseId }));
  });
}

/**
 * 自己改一条考纲对上了哪些知识点（考几门课就从几门课里挑）：选好的排成小签（点了去掉），打字找知识点（名字、别名都认）。
 * 一个都不选就是「课里没有对应的知识点」。改过的之后重新对照不动它，想交还给程序就「恢复自动对照」。
 */
export function SyllabusMatchEditor({
  examPlanId,
  courses,
  entry,
  onDone,
}: {
  examPlanId: string;
  /** 这场考试考的几门课。 */
  courses: { id: string; name: string }[];
  entry: SyllabusEntry;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const lists = useQueries({ queries: courses.map((course) => queries.courseConcepts(course.id)) });
  const concepts = mergeConcepts(
    courses.map((course, index) => ({ courseId: course.id, concepts: lists[index].data ?? [] })),
  );
  const failed = lists.filter((list) => list.isError);
  const [picked, setPicked] = useState<SyllabusConcept[]>(entry.concepts);
  const [partial, setPartial] = useState(entry.partial);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);

  const save = useMutation({
    mutationFn: (ids: string[] | null) =>
      ipc.syllabus.setMatch(examPlanId, entry.id, ids, partial && !!ids?.length),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: qk.syllabus.one(examPlanId) });
      onDone();
    },
  });

  const candidates = rankByName(
    query,
    concepts.filter((concept) => picked.every((one) => !conceptIds(one).includes(concept.id))),
    namesOf,
  );
  // 别名，考几门课时前面写是哪门课的。
  const hintOf = (concept: Candidate) =>
    [
      courses.length > 1 ? courses.find((course) => course.id === concept.courseId)?.name : null,
      concept.aliases?.slice(0, 3).join(t("common.listSep")),
    ]
      .filter(Boolean)
      .join(" · ");
  const showList = open && (candidates.length > 0 || query.trim() !== "");
  // 靠近底边的那几条，候选会伸到视野外（手机上还有键盘）：露出来。
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (showList) listRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [showList, candidates.length]);
  const at = Math.min(active, Math.max(candidates.length - 1, 0));

  function choose(index: number) {
    const concept = candidates[index];
    if (!concept) return;
    setPicked((now) => [...now, { id: concept.id, course_id: concept.courseId, name: concept.name, twins: [] }]);
    setQuery("");
    setActive(0);
    setOpen(false);
  }

  return (
    <div className="ca-syllabus-edit" data-syllabus-edit>
      {picked.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5" aria-label={t("syllabus.match.picked")}>
          {picked.map((concept) => (
            <li key={concept.id} className="min-w-0 max-w-full">
              <button
                type="button"
                className="ca-kn-chip gap-1.5"
                aria-label={t("syllabus.match.remove", { name: concept.name })}
                title={t("syllabus.match.remove", { name: concept.name })}
                onClick={() => {
                  setPicked((now) => now.filter((one) => one.id !== concept.id));
                  inputRef.current?.focus({ preventScroll: true });
                }}
              >
                <span className="min-w-0 truncate" title={concept.name}>{concept.name}</span>
                <X aria-hidden="true" className="h-3 w-3 flex-none text-[var(--text-faint)]" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs leading-5 text-[var(--text-muted)]">{t("syllabus.match.none")}</p>
      )}

      <div className="relative mt-2 max-w-[22rem]">
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label={t("syllabus.match.search")}
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showList && candidates.length > 0 ? `${listId}-${at}` : undefined}
          placeholder={t("syllabus.match.search")}
          value={query}
          autoComplete="off"
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={(event) => {
            // 输入法还在选字：回车、方向键都是给它的。
            if (event.nativeEvent.isComposing) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setOpen(true);
              const step = event.key === "ArrowDown" ? 1 : -1;
              if (candidates.length > 0) setActive((at + step + candidates.length) % candidates.length);
            } else if (event.key === "Enter") {
              event.preventDefault();
              if (showList) choose(at);
            } else if (event.key === "Backspace" && query === "") {
              setPicked((now) => now.slice(0, -1));
            } else if (event.key === "Escape") {
              // 对话框那边见到是这个框里按的就不关整页（SyllabusMap 的 onEscapeKeyDown）。
              if (showList) setOpen(false);
              else onDone();
            }
          }}
          className="h-9 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 text-sm text-[var(--text-strong)] outline-none transition-colors placeholder:text-[var(--text-faint)] hover:border-[var(--border-strong)] focus-visible:border-[var(--focus-ring)]"
        />
        {showList && (
          <div ref={listRef} className="ca-suggest ca-syllabus-suggest">
            {candidates.length === 0 ? (
              <p id={listId} className="ca-suggest-empty">
                {lists.some((list) => list.isPending) ? t("common.loading") : t("syllabus.match.noResult")}
              </p>
            ) : (
              <ul id={listId} role="listbox" aria-label={t("syllabus.match.search")}>
                {candidates.map((concept, index) => (
                  <li
                    key={concept.id}
                    id={`${listId}-${index}`}
                    role="option"
                    aria-selected={index === at}
                    className="ca-suggest-option"
                    onMouseEnter={() => setActive(index)}
                    // 按下就选：不让输入框先失焦（失焦会收起候选）。
                    onMouseDown={(event) => {
                      event.preventDefault();
                      choose(index);
                    }}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="ca-suggest-option-label">{concept.name}</span>
                      {hintOf(concept) && (
                        <span className="ca-suggest-option-hint">{hintOf(concept)}</span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
      {failed.length > 0 && (
        <ErrorNote
          className="mt-2"
          error={failed[0].error}
          onRetry={() => failed.forEach((list) => void list.refetch())}
        />
      )}

      {picked.length > 0 && (
        <label className="mt-2 flex min-h-7 w-fit items-center gap-2 text-xs text-[var(--text-normal)]">
          <input type="checkbox" checked={partial} onChange={(event) => setPartial(event.target.checked)} />
          {t("syllabus.match.partial")}
        </label>
      )}
      {save.isError && <ErrorNote className="mt-2" error={save.error} />}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="primary"
          size="sm"
          className="ca-touch-44"
          disabled={save.isPending}
          onClick={() => save.mutate(picked.map((concept) => concept.id))}
        >
          {t("syllabus.match.save")}
        </Button>
        <Button type="button" variant="ghost" size="sm" className="ca-touch-44" disabled={save.isPending} onClick={onDone}>
          {t("common.cancel")}
        </Button>
        {entry.manual && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="ca-touch-44 ml-auto"
            disabled={save.isPending}
            onClick={() => save.mutate(null)}
          >
            {t("syllabus.match.restore")}
          </Button>
        )}
      </div>
    </div>
  );
}
