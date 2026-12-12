import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Search, Trash2 } from "lucide-react";
import { Modal } from "@/ui/dialog";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { ipc, type GlossaryTerm } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";

/** 术语多过这么多条时给一个筛选框。 */
const FILTER_FROM = 10;

interface Row extends GlossaryTerm {
  key: number;
}

const inputClass =
  "min-w-0 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-2 py-1.5 text-sm text-[var(--text-strong)] outline-none placeholder:text-[var(--text-faint)] focus:border-[var(--focus-ring)]";

/**
 * 一门课翻成某种语言时用的术语表：原文 → 译法。AI 翻译时从讲稿里挑的标「AI 挑的」，
 * 用户改过的那条就算用户的（后端合并时用户的优先）。整份保存。
 */
export function TranslationGlossaryDialog({
  videoId,
  lang,
  langLabel,
  onClose,
}: {
  videoId: string;
  lang: string;
  langLabel: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: qk.glossary(videoId, lang),
    queryFn: () => ipc.translation.glossary(videoId, lang),
  });
  const [rows, setRows] = useState<Row[] | null>(null);
  const [filter, setFilter] = useState("");
  const nextKey = useRef(0);
  const focusKey = useRef<number | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (rows !== null || !query.data) return;
    setRows(query.data.terms.map((term) => ({ ...term, key: nextKey.current++ })));
  }, [query.data, rows]);

  useEffect(() => {
    if (focusKey.current == null) return;
    const input = listRef.current?.querySelector<HTMLInputElement>(`[data-term-key="${focusKey.current}"]`);
    focusKey.current = null;
    input?.focus();
  }, [rows]);

  const save = useMutation({
    mutationFn: (terms: GlossaryTerm[]) => ipc.translation.saveGlossary(videoId, lang, terms),
    onSuccess: (saved) => {
      qc.setQueryData(qk.glossary(videoId, lang), saved);
      onClose();
    },
  });

  const visible = useMemo(() => {
    if (!rows) return [];
    const needle = filter.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter(
      (row) => row.source.toLowerCase().includes(needle) || row.target.toLowerCase().includes(needle),
    );
  }, [rows, filter]);

  function update(key: number, field: "source" | "target", value: string) {
    setRows((current) =>
      (current ?? []).map((row) => (row.key === key ? { ...row, [field]: value, origin: "user" } : row)),
    );
  }

  function remove(key: number) {
    setRows((current) => (current ?? []).filter((row) => row.key !== key));
  }

  function add() {
    const key = nextKey.current++;
    focusKey.current = key;
    setFilter("");
    setRows((current) => [...(current ?? []), { key, source: "", target: "", origin: "user" }]);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!rows) return;
    save.mutate(
      rows
        .filter((row) => row.source.trim() && row.target.trim())
        .map(({ source, target, origin }) => ({ source: source.trim(), target: target.trim(), origin })),
    );
  }

  const count = rows?.filter((row) => row.source.trim() && row.target.trim()).length ?? 0;

  return (
    <Modal
      open
      size="xl"
      locked={save.isPending}
      title={t("glossary.title", { lang: langLabel })}
      description={t("glossary.hint", { lang: langLabel })}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {query.isPending && (
        <p role="status" className="mt-4 text-sm text-[var(--text-muted)]">
          {t("glossary.loading")}
        </p>
      )}
      {query.isError && <ErrorNote className="mt-4" error={query.error} onRetry={() => void query.refetch()} />}
      {rows && (
        <form onSubmit={submit} className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            {rows.length > FILTER_FROM && (
              <label className="relative min-w-0 flex-1 basis-40">
                <span className="sr-only">{t("glossary.filter")}</span>
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-faint)]"
                />
                <input
                  type="search"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder={t("glossary.filterPlaceholder")}
                  className={`${inputClass} pl-7`}
                />
              </label>
            )}
            <span className="ml-auto text-xs tabular-nums text-[var(--text-faint)]">
              {t("glossary.count", { count })}
            </span>
          </div>
          {rows.length === 0 ? (
            <p className="text-sm text-[var(--text-muted)]">{t("glossary.empty")}</p>
          ) : visible.length === 0 ? (
            <p className="text-sm text-[var(--text-muted)]">{t("glossary.noMatch")}</p>
          ) : (
            <>
              <div
                aria-hidden="true"
                className="grid grid-cols-[minmax(0,1fr)_1rem_minmax(0,1fr)_2.75rem] gap-x-2 px-0.5 text-xs text-[var(--text-faint)]"
              >
                <span>{t("glossary.source")}</span>
                <span />
                <span>{t("glossary.target")}</span>
                <span />
              </div>
              {/* 矮屏（横屏手机）整张弹层一起滚，列表不自己滚：两层滚动会把最后几行压进底部安全区。 */}
              <ul
                ref={listRef}
                className="space-y-1.5 pr-0.5 [@media(min-height:640px)]:max-h-[min(50vh,420px)] [@media(min-height:640px)]:overflow-y-auto"
              >
                {visible.map((row) => {
                  const index = rows.indexOf(row) + 1;
                  return (
                    <li
                      key={row.key}
                      className="grid grid-cols-[minmax(0,1fr)_1rem_minmax(0,1fr)_2.75rem] items-center gap-x-2"
                    >
                      <input
                        data-term-key={row.key}
                        aria-label={t("glossary.sourceOf", { index })}
                        value={row.source}
                        onChange={(event) => update(row.key, "source", event.target.value)}
                        autoCapitalize="off"
                        autoCorrect="off"
                        spellCheck={false}
                        className={inputClass}
                      />
                      <span aria-hidden="true" className="text-center text-[var(--text-faint)]">
                        →
                      </span>
                      <span className="relative min-w-0">
                        <input
                          aria-label={t("glossary.targetOf", { index })}
                          value={row.target}
                          onChange={(event) => update(row.key, "target", event.target.value)}
                          autoCapitalize="off"
                          autoCorrect="off"
                          spellCheck={false}
                          aria-description={row.origin === "ai" ? t("glossary.byAi") : undefined}
                          className={`${inputClass} ${row.origin === "ai" ? "pr-8" : ""}`}
                        />
                        {row.origin === "ai" && (
                          <span
                            aria-hidden="true"
                            title={t("glossary.byAi")}
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-[length:var(--fs-2xs)] text-[var(--text-faint)]"
                          >
                            AI
                          </span>
                        )}
                      </span>
                      <button
                        type="button"
                        onClick={() => remove(row.key)}
                        aria-label={
                          row.source.trim()
                            ? t("glossary.remove", { term: row.source.trim() })
                            : t("glossary.removeEmpty")
                        }
                        title={row.source.trim() ? t("glossary.remove", { term: row.source.trim() }) : undefined}
                        className="ca-icon-btn ca-touch-44 grid h-8 w-8 place-items-center"
                      >
                        <Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {save.isError && <ErrorNote error={save.error} />}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button type="button" variant="ghost" size="sm" onClick={add} disabled={save.isPending}>
              <Plus aria-hidden="true" className="h-3.5 w-3.5" />
              {t("glossary.add")}
            </Button>
            <div className="ml-auto flex items-center gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={save.isPending}>
                {t("glossary.cancel")}
              </Button>
              <Button type="submit" variant="primary" size="sm" disabled={save.isPending}>
                {save.isPending ? t("glossary.saving") : t("glossary.save")}
              </Button>
            </div>
          </div>
        </form>
      )}
    </Modal>
  );
}
