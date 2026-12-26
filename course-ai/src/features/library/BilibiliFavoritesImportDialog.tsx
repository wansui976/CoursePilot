import { ImportErrorNote } from "./ImportRepair";
import { QualityField } from "./QualityField";
import { useQualityPresets } from "./useQualityPresets";
import { useImportActions } from "./importStages";
import { open } from "@tauri-apps/plugin-dialog";
import { remove } from "@tauri-apps/plugin-fs";
import { isMobile } from "@/lib/platform";
import { persistPickedFile } from "@/lib/mobileFiles";
import { bilibiliVideoKey, favoriteOnlineLinks, favoritePageCount, onlineStudyQuery } from "@/lib/bilibiliOnlineStudy";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Button } from "@/ui/button";
import { humanizeError } from "@/lib/errors";
import { qk } from "@/lib/queryKeys";
import { ipc, type DownloadRequest } from "@/lib/ipc";
import type { BilibiliFavoriteFolder, BilibiliFavoriteInfo, BilibiliFavoriteMedia, BilibiliFavoriteProbeProgress } from "@/lib/types";
import { formatMs } from "@/lib/time";
import { cn } from "@/lib/utils";
import { Modal } from "@/ui/dialog";
import { Skeleton } from "@/ui/skeleton";
import { Virtuoso } from "react-virtuoso";
import { isActiveDownload, useDownloads } from "@/stores/downloads";
import { BilibiliQrLogin } from "./BilibiliQrLogin";

/** 视频比这多就用虚拟列表，只渲染看得见的几行。 */
const VIRTUALIZE_ABOVE = 200;

/** 虚拟列表贴着边框滚，上下的留白放在内容里（写在框上的话，最后一行会在边框里面就被截断）。 */
const ListPadding = () => <div className="h-1.5" />;
const VIRTUAL_LIST_PADDING = { Header: ListPadding, Footer: ListPadding };

type Step = "loading" | "folders" | "items" | "cookie" | "done";

function canonicalVideoKey(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const url = new URL(rawUrl);
    const bvid = url.pathname.match(/\/video\/(BV[a-zA-Z0-9]+)/i)?.[1];
    if (!bvid) return null;
    const rawPage = url.searchParams.get("p") ?? "1";
    const page = /^\d+$/.test(rawPage) && Number(rawPage) > 0 ? Number(rawPage) : 1;
    // BVID 使用大小写敏感的 Base58 字符集，不能统一转大写，否则可能错误合并不同视频。
    return `${bvid}:${page}`;
  } catch {
    return null;
  }
}

export function BilibiliFavoritesImportDialog({
  courseId,
  onClose,
  returnFocusRef,
  onlineOnly = false,
  onOpenOnline,
}: {
  courseId: string;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onlineOnly?: boolean;
  onOpenOnline?: () => void;
}) {
  const { t } = useTranslation();
  const imports = useImportActions();
  const queryClient = useQueryClient();
  const restoreFocusRef = useRef<HTMLElement | null>(
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const qualityPresets = useQualityPresets();
  const [step, setStep] = useState<Step>("loading");
  const [folders, setFolders] = useState<BilibiliFavoriteFolder[]>([]);
  const [info, setInfo] = useState<BilibiliFavoriteInfo | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filterQuery, setFilterQuery] = useState("");
  const [cookieReason, setCookieReason] = useState<"missing" | "expired">("missing");
  const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined);
  const [useSub, setUseSub] = useState(true);
  const [autocorrect, setAutocorrect] = useState(true);
  // 只取字幕、不下载视频；只存链接时（手机）是「顺便整理成讲次」。
  const [subtitleOnly, setSubtitleOnly] = useState(false);
  const [lectures, setLectures] = useState<number | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [enqueueing, setEnqueueing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ queued: number; skipped: number } | null>(null);
  const [queueProgress, setQueueProgress] = useState<{ queued: number; total: number } | null>(null);
  const [probeProgress, setProbeProgress] = useState<BilibiliFavoriteProbeProgress | null>(null);
  const probeAbortRef = useRef<AbortController | null>(null);

  const failedFolder = useRef<BilibiliFavoriteFolder | null>(null);
  const loadFolders = useCallback(async () => {
    failedFolder.current = null;
    setError(null);
    setStep("loading");
    try {
      const hasCookies = await ipc.tools.hasBilibiliCookies();
      if (!hasCookies) {
        setCookieReason("missing");
        setStep("cookie");
        return;
      }
      // 后端枚举命令会在读取收藏夹时验证 nav 登录态，避免额外发起重复请求。
      const rows = await ipc.tools.listBilibiliFavorites();
      setFolders(rows);
      setStep("folders");
    } catch (cause) {
      const message = String(cause);
      setError(humanizeError(cause));
      if (/cookie|登录|login|412|-101/i.test(message)) {
        setCookieReason("expired");
        setStep("cookie");
      } else {
        setStep("folders");
      }
    }
  }, []);

  useEffect(() => {
    void loadFolders();
  }, [loadFolders]);

  const pickCookie = async () => {
    if (preparing) return;
    setPreparing(true);
    setError(null);
    try {
      const file = await open({
        multiple: false,
        pickerMode: "document",
        filters: [{ name: "cookies.txt", extensions: ["txt"] }],
      });
      if (!file || Array.isArray(file)) return;
      const temporary = isMobile() ? await persistPickedFile(file, "bilibili-cookie-imports", `cookie-${Date.now()}.txt`) : null;
      try {
        await ipc.tools.setBilibiliCookies(temporary ?? file);
      } finally {
        if (temporary) await remove(temporary).catch(() => undefined);
      }
      await loadFolders();
    } catch (cause) {
      setError(humanizeError(cause));
      setStep("cookie");
    } finally {
      setPreparing(false);
    }
  };

  const openFolder = async (nextFolder: BilibiliFavoriteFolder) => {
    if (preparing) return;
    const controller = new AbortController();
    probeAbortRef.current = controller;
    setInfo(null);
    setFilterQuery("");
    setQueueProgress(null);
    setProbeProgress(null);
    setError(null);
    setStep("loading");
    setPreparing(true);
    try {
      const nextInfo = await ipc.tools.probeBilibiliFavorite(
        nextFolder.id,
        setProbeProgress,
        controller.signal,
      );
      setInfo(nextInfo);
      setSelected(new Set(nextInfo.items.map((item) => item.bvid)));
      const globalAutocorrect = await ipc.settings.get("subtitle_autocorrect").catch(() => null);
      setAutocorrect(globalAutocorrect !== "false");
      setStep("items");
    } catch (cause) {
      if (controller.signal.aborted) {
        setError(null);
      } else {
        failedFolder.current = nextFolder;
        setError(humanizeError(cause));
      }
      setStep("folders");
    } finally {
      if (probeAbortRef.current === controller) probeAbortRef.current = null;
      setPreparing(false);
    }
  };

  const cancelFavoriteProbe = () => {
    probeAbortRef.current?.abort();
  };

  async function selectNewParts() {
    if (!info) return;
    try {
      const existing = new Set((await ipc.onlineStudy.list(courseId)).map(row => bilibiliVideoKey(row.url)));
      const fresh = info.items.filter(item => favoriteOnlineLinks([item]).some(link => !existing.has(bilibiliVideoKey(link.url))));
      setSelected(new Set(fresh.map(item => item.bvid)));
      setError(null);
    } catch (cause) { setError(humanizeError(cause)); }
  }

  const selectedItems = info?.items.filter((item) => selected.has(item.bvid)) ?? [];
  const selectedPages = selectedItems.reduce(
    (total, item) => total + favoritePageCount(item),
    0,
  );
  const filteredItems = useMemo(() => {
    const query = filterQuery.trim().toLocaleLowerCase();
    if (!query) return info?.items ?? [];
    return (info?.items ?? []).filter((item) =>
      [item.title, item.uploader ?? "", item.bvid]
        .some((value) => value.toLocaleLowerCase().includes(query)),
    );
  }, [filterQuery, info]);
  const allSelected = info != null && selected.size === info.items.length;
  // 按整个收藏夹算，不按搜索结果算：边打字边筛时框的高度不跳。
  const virtualized = info != null && info.items.length > VIRTUALIZE_ABOVE;

  const toggle = (bvid: string) => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(bvid)) next.delete(bvid);
      else next.add(bvid);
      return next;
    });
  };

  const toggleAll = () => {
    if (!info) return;
    setSelected(
      allSelected ? new Set() : new Set(info.items.map((item) => item.bvid)),
    );
  };

  const renderFavoriteItem = (item: BilibiliFavoriteMedia) => {
    const meta = [item.uploader, item.page_count > 1 ? `${item.page_count}P` : null].filter(Boolean).join(" · ");
    return (
      <label
        key={item.bvid}
        className="flex cursor-pointer items-start gap-2 rounded px-2 py-1.5 text-sm hover:bg-[var(--surface-card-hover)]"
      >
        <input
          type="checkbox"
          checked={selected.has(item.bvid)}
          onChange={() => toggle(item.bvid)}
          className="mt-0.5"
        />
        <span className="min-w-0 flex-1">
          <span title={item.title} className="line-clamp-2 break-words text-[var(--text-normal)]">{item.title}</span>
          {meta && <span className="block truncate text-xs text-[var(--text-faint)]">{meta}</span>}
        </span>
        {item.duration_ms != null && (
          <span className="flex-none text-xs leading-5 tabular-nums text-[var(--text-faint)]">
            {formatMs(item.duration_ms)}
          </span>
        )}
      </label>
    );
  };

  const runImport = async () => {
    if (!info || selectedItems.length === 0 || enqueueing) return;
    setError(null);
    setEnqueueing(true);
    let queued = 0;
    let skipped = 0;
    const total = selectedPages;
    const batchSize = 200;
    try {
      if (onlineOnly) {
        const links = favoriteOnlineLinks(selectedItems);
        const saved = await ipc.onlineStudy.addLinks(courseId, links);
        if (saved.added > 0) await queryClient.invalidateQueries({ queryKey: onlineStudyQuery(courseId) });
        setResult({ queued: saved.added, skipped: saved.skipped + selectedPages - links.length });
        if (!subtitleOnly) {
          setStep("done");
          return;
        }
      }
      // 同时检查已入库视频和仍在下载的任务；重复收藏不会再创建第二份下载任务。
      const videos = await ipc.videos.list(courseId);
      const queue = useDownloads.getState();
      const known = new Set<string>();
      for (const video of videos) {
        const key = canonicalVideoKey(video.source_uri);
        if (key) known.add(key);
      }
      for (const id of queue.order) {
        const job = queue.byId[id];
        if (!job || job.courseId !== courseId || !isActiveDownload(job.status)) continue;
        const key = canonicalVideoKey(job.url);
        if (key) known.add(key);
      }

      setQueueProgress({ queued: 0, total });
      let requests: DownloadRequest[] = [];
      const flushBatch = async () => {
        if (requests.length === 0) return;
        const batch = requests;
        const jobs = await imports.enqueue(courseId, batch);
        useDownloads.getState().addMany(jobs);
        queued += jobs.length;
        requests = [];
        setQueueProgress({ queued, total });
      };

      for (const item of selectedItems) {
        const pageCount = favoritePageCount(item);
        for (let page = 1; page <= pageCount; page += 1) {
          const url = pageCount > 1 ? `${item.url}?p=${page}` : item.url;
          const key = canonicalVideoKey(url);
          if (key && known.has(key)) {
            skipped += 1;
            continue;
          }
          if (key) known.add(key);
          requests.push({
            url,
            title: pageCount > 1 ? `${item.title} · P${page}` : item.title,
            ...(subtitleOnly
              ? { subtitleOnly: true, subtitleAutocorrect: autocorrect }
              : {
                  maxHeight,
                  subLang: useSub ? "ai-zh" : undefined,
                  subtitleAutocorrect: useSub ? autocorrect : undefined,
                }),
          });
          // 小批次入队，避免大收藏夹一次性向 Tauri IPC 传递数万条请求。
          if (requests.length >= batchSize) await flushBatch();
        }
      }
      await flushBatch();
      if (onlineOnly) {
        setLectures(queued);
        setStep("done");
        return;
      }

      if (queued === 0) {
        setResult({ queued: 0, skipped });
        setStep("done");
        return;
      }

      await queryClient.invalidateQueries({ queryKey: qk.videos.list(courseId) });
      setResult({ queued, skipped });
      setStep("done");
    } catch (cause) {
      // 如果 IPC 响应丢失但后端已接受任务，先同步队列快照，避免用户重试时重复入队。
      if (!onlineOnly) {
        const snapshot = await ipc.downloads.list().catch(() => null);
        if (snapshot) useDownloads.getState().seed(snapshot);
      }
      setError(humanizeError(cause));
      if (queued > 0) setQueueProgress({ queued, total });
    } finally {
      setEnqueueing(false);
    }
  };

  const closeBlocked = preparing || step === "loading" || enqueueing;

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !closeBlocked) onClose();
      }}
      locked={closeBlocked}
      title={t("bilibiliFavorites.title")}
      titleClassName="mb-3 flex-none"
      size="lg"
      className="flex flex-col"
      overlayTestId="bilibili-favorites-import-overlay"
      returnFocusTo={() => returnFocusRef?.current ?? restoreFocusRef.current}
    >
      {step === "loading" && !probeAbortRef.current && (
        <div role="status" aria-label={t("bilibiliFavorites.loading")} className="space-y-3">
          <Skeleton className="h-3.5 w-3/5" />
          <div className="space-y-1 rounded-lg border border-[var(--border-subtle)] p-1.5">
            {["w-2/5", "w-1/2", "w-1/3", "w-2/5"].map((width, index) => (
              <div key={index} className="flex min-h-11 items-center px-2">
                <Skeleton className={`h-3.5 ${width}`} />
              </div>
            ))}
          </div>
        </div>
      )}

      {step === "loading" && probeAbortRef.current && (
        <div className="space-y-3 py-5 text-center">
          <p role="status" aria-live="polite" className="text-sm text-[var(--text-muted)]">
            {t("bilibiliFavorites.loading")}
          </p>
          {probeProgress && (
            <div className="space-y-1">
              <p className="text-xs tabular-nums text-[var(--text-muted)]">
                {t("bilibiliFavorites.probeProgress", {
                  fetched: probeProgress.fetched_count,
                  total: probeProgress.total_count || "—",
                  page: probeProgress.page,
                })}
              </p>
              {probeProgress.skipped_count > 0 && (
                <p className="text-xs text-[var(--text-faint)]">
                  {t("bilibiliFavorites.probeSkipped", { count: probeProgress.skipped_count })}
                </p>
              )}
            </div>
          )}
          <Button size="sm" variant="outline" onClick={cancelFavoriteProbe}>
            {t("bilibiliFavorites.cancelLoading")}
          </Button>
        </div>
      )}

      {step === "cookie" && (
        <div className="space-y-3 text-sm text-[var(--text-muted)]">
          {/* 读不出来的原因放最上面，写了原因就不再另说一遍「登录可能失效」。 */}
          {error ? (
            <ImportErrorNote source="bilibili" error={error} retry={loadFolders} login={() => setStep("cookie")} onRetry={() => void loadFolders()} />
          ) : cookieReason === "expired" ? (
            <p dangerouslySetInnerHTML={{ __html: t("bilibiliFavorites.cookieExpired") }} />
          ) : (
            <p>{t("bilibiliFavorites.cookieNeeded")}</p>
          )}
          <BilibiliQrLogin
            onLoggedIn={() => {
              setError(null);
              void loadFolders();
            }}
          />
          <p className="text-xs font-medium text-[var(--text-muted)]">
            {t("bilibiliQrLogin.orCookieFile")}
          </p>
          {onlineOnly ? <p>{t("bilibiliFavorites.mobileCookieHint")}</p> : <ol className="list-decimal space-y-1 pl-5 text-xs leading-relaxed">
            <li dangerouslySetInnerHTML={{ __html: t("bilibiliFavorites.chromeExtension") }} />
            <li>{t("bilibiliFavorites.cookieStep1")}</li>
            <li>{t("bilibiliFavorites.cookieStep2")}</li>
          </ol>}
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="outline" disabled={preparing} onClick={onClose}>
              {t("bilibiliFavorites.cancel")}
            </Button>
            <Button size="sm" disabled={preparing} onClick={() => void pickCookie()}>
              {preparing ? t("bilibiliFavorites.importing") : t("bilibiliFavorites.selectCookies")}
            </Button>
          </div>
        </div>
      )}

      {step === "folders" && (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          <p className="text-xs text-[var(--text-muted)]">{t("bilibiliFavorites.folderIntro")}</p>
          {error && <ImportErrorNote source="bilibili" error={error} retry={() => failedFolder.current ? openFolder(failedFolder.current) : loadFolders()} onRetry={() => void loadFolders()} />}
          {/* 没读出来时上面已经写了原因，不再说「没有读到收藏夹」。 */}
          {!(error && folders.length === 0) && (
            <div className="ca-thin-scroll min-h-0 [@media(max-height:500px)]:min-h-32 flex-1 space-y-1 overflow-auto rounded-lg border border-[var(--border-subtle)] p-1.5">
              {folders.length === 0 ? (
                <p className="py-8 text-center text-sm text-[var(--text-muted)]">
                  {t("bilibiliFavorites.noFolders")}
                </p>
              ) : folders.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => void openFolder(item)}
                  disabled={preparing}
                  className="flex w-full items-center gap-3 rounded-lg px-3 py-3 text-left hover:bg-[var(--surface-card-hover)] disabled:opacity-60"
                >
                  <span className="min-w-0 flex-1">
                    <span title={item.title} className="block truncate text-sm font-medium text-[var(--text-strong)]">
                      {item.title}
                    </span>
                    <span className="block text-xs text-[var(--text-muted)]">
                      {t("bilibiliFavorites.folderCount", { count: item.media_count })}
                    </span>
                  </span>
                  {item.is_private && (
                    <span className="rounded-full bg-[var(--surface-card)] px-2 py-0.5 text-[length:var(--fs-2xs)] text-[var(--text-muted)]">
                      {t("bilibiliFavorites.private")}
                    </span>
                  )}
                  <span aria-hidden="true" className="text-[var(--text-faint)]">›</span>
                </button>
              ))}
            </div>
          )}
          <div className="flex justify-end">
            <Button size="sm" variant="outline" onClick={onClose}>
              {t("bilibiliFavorites.cancel")}
            </Button>
          </div>
        </div>
      )}

      {step === "items" && info && (
        <>
          <div className="mb-2 flex-none">
            <button
              type="button"
              className="mb-1 text-xs text-[var(--text-muted)] hover:text-[var(--text-normal)]"
              onClick={() => {
                setError(null);
                setInfo(null);
                setStep("folders");
              }}
            >
              ‹ {t("bilibiliFavorites.backToFolders")}
            </button>
            <p title={info.title} className="truncate text-sm font-medium text-[var(--text-strong)]">{info.title}</p>
            <p className="text-xs text-[var(--text-muted)]">
              {t("bilibiliFavorites.totalCount", { count: info.total_count })}
              {info.skipped_count > 0 && ` · ${t("bilibiliFavorites.skippedCount", { count: info.skipped_count })}`}
            </p>
          </div>
          {error && <ImportErrorNote source="bilibili" error={error} retry={runImport} />}
          <input
            type="search"
            value={filterQuery}
            onChange={(event) => setFilterQuery(event.target.value)}
            placeholder={t("bilibiliFavorites.searchPlaceholder")}
            aria-label={t("bilibiliFavorites.searchPlaceholder")}
            className="mb-2 h-9 w-full flex-none rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 text-sm text-[var(--text-normal)] outline-none placeholder:text-[var(--text-faint)] focus:border-[var(--accent-text)]"
          />
          <div className="mb-2 flex flex-none flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" onClick={toggleAll}>
              {allSelected ? t("bilibiliFavorites.deselectAll") : t("bilibiliFavorites.selectAll")}
            </Button>
            {onlineOnly && (
              <Button
                size="sm"
                variant="outline"
                disabled={enqueueing}
                title={t("bilibiliFavorites.selectNewPartsHint")}
                onClick={() => void selectNewParts()}
              >
                {t("bilibiliFavorites.selectNewParts")}
              </Button>
            )}
            <span className="ml-auto text-xs tabular-nums text-[var(--text-muted)]">
              {t("bilibiliFavorites.selected", { selected: selectedItems.length, total: info.items.length })}
            </span>
          </div>
          {/* 对话框只有最大高度，里面写 height: 100% 会塌成 0（虚拟列表）或撑成全长、没法滚。
              短清单由这个框自己滚；长清单给框一个定高（放不下时照样缩），虚拟列表绝对定位铺满它。 */}
          <div
            data-testid="favorite-list"
            className={cn(
              "ca-thin-scroll relative mb-3 min-h-0 [@media(max-height:500px)]:min-h-32 overflow-y-auto rounded-lg border border-[var(--border-subtle)] p-1.5",
              virtualized ? "h-[32rem]" : "flex-1",
            )}
          >
            {info.items.length === 0 ? (
              <p className="py-8 text-center text-sm text-[var(--text-muted)]">
                {t("bilibiliFavorites.noVideos")}
              </p>
            ) : filteredItems.length === 0 ? (
              <p className="py-8 text-center text-sm text-[var(--text-muted)]">
                {t("bilibiliFavorites.noSearchResults")}
              </p>
            ) : virtualized ? (
              <Virtuoso
                className="ca-thin-scroll"
                style={{ position: "absolute", inset: 0, height: "auto" }}
                components={VIRTUAL_LIST_PADDING}
                data={filteredItems}
                computeItemKey={(_index, item) => item.bvid}
                itemContent={(_index, item) => <div className="px-1.5 pb-0.5">{renderFavoriteItem(item)}</div>}
              />
            ) : (
              <div className="space-y-0.5">
                {filteredItems.map((item) => renderFavoriteItem(item))}
              </div>
            )}
          </div>

          <label
            className="mb-2 flex flex-none items-center gap-2 text-xs text-[var(--text-muted)]"
            title={t("onlineLecture.subtitleOnlyHint")}
          >
            <input type="checkbox" checked={subtitleOnly} onChange={(event) => setSubtitleOnly(event.target.checked)} />
            {t(onlineOnly ? "onlineLecture.alsoLectures" : "onlineLecture.subtitleOnly")}
          </label>
          {!onlineOnly && <div className="mb-3 flex-none space-y-2">
            {!subtitleOnly && <QualityField
              name="favorites-quality"
              label={t("bilibiliFavorites.qualityLimit")}
              options={qualityPresets}
              value={maxHeight}
              onChange={setMaxHeight}
            />}
            {!subtitleOnly && <label className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
              <input type="checkbox" checked={useSub} onChange={(event) => setUseSub(event.target.checked)} />
              {t("bilibiliFavorites.preferSubtitle")}
            </label>}
            <label className="flex items-center gap-2 pl-5 text-xs text-[var(--text-muted)]">
              <input type="checkbox" checked={autocorrect} disabled={!useSub && !subtitleOnly} onChange={(event) => setAutocorrect(event.target.checked)} />
              {t("bilibiliFavorites.aiCorrection")}
            </label>
          </div>}
          {onlineOnly && !subtitleOnly && <p className="mb-3 text-xs text-[var(--text-muted)]">{t("bilibiliFavorites.onlineHint")}</p>}

          <div className="flex flex-none justify-between gap-2">
            <Button size="sm" variant="outline" onClick={() => {
              setInfo(null);
              setError(null);
              setStep("folders");
            }}>
              {t("bilibiliFavorites.back")}
            </Button>
            <div className="flex min-w-0 flex-col items-end gap-1">
              {queueProgress && (enqueueing || (error && queueProgress.queued > 0)) && (
                <span className="text-[length:var(--fs-2xs)] tabular-nums text-[var(--text-muted)]">
                  {t("bilibiliFavorites.queueProgress", { queued: queueProgress.queued, total: queueProgress.total })}
                </span>
              )}
              <Button size="sm" variant="primary" disabled={selectedPages === 0 || enqueueing} onClick={() => void runImport()}>
                {enqueueing
                  ? t(onlineOnly ? "bilibiliFavorites.importing" : "bilibiliFavorites.queuing")
                  : t(onlineOnly ? "bilibiliFavorites.onlineCount" : "bilibiliFavorites.importCount", { count: selectedPages })}
              </Button>
            </div>
          </div>
        </>
      )}

      {step === "done" && result && (
        <div className="space-y-4">
          <p className="text-sm text-[var(--text-normal)]">
            {t(
              onlineOnly
                ? result.skipped > 0 ? "bilibiliFavorites.onlineDone" : "bilibiliFavorites.onlineDoneAll"
                : "bilibiliFavorites.doneSummary",
              { queued: result.queued, skipped: result.skipped },
            )}
          </p>
          {lectures !== null && lectures > 0 && (
            <p className="text-sm text-[var(--text-normal)]">{t("onlineLecture.lecturesQueued", { count: lectures })}</p>
          )}
          {lectures === null && (
            <p className="text-xs text-[var(--text-muted)]">{t(onlineOnly ? "bilibiliFavorites.onlineHint" : "bilibiliFavorites.doneHint")}</p>
          )}
          <div className="flex justify-end gap-2">
            <Button size="sm" variant={onlineOnly && onOpenOnline ? "default" : "primary"} onClick={onClose}>{t("bilibiliFavorites.doneClose")}</Button>
            {onlineOnly && onOpenOnline && <Button size="sm" variant="primary" onClick={onOpenOnline}>{t("bilibiliFavorites.openOnline")}</Button>}
          </div>
        </div>
      )}
    </Modal>
  );
}
