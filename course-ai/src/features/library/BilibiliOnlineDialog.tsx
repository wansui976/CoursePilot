import { useId, useRef, useState, type RefObject } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ipc, type OnlineVideo } from "@/lib/ipc";
import { bilibiliVideoKey, onlineStudyQuery } from "@/lib/bilibiliOnlineStudy";
import { lectureOf, SUBTITLE_ACCEPT } from "@/lib/onlineLecture";
import { readPlaybackProgress } from "@/lib/playback";
import { isMobile } from "@/lib/platform";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { bilibiliShare } from "@/lib/sourceUrl";
import { useOptionalShell } from "@/app/shell";
import { useDownloads } from "@/stores/downloads";
import { usePlayer } from "@/stores/player";
import { Button } from "@/ui/button";
import { Modal } from "@/ui/dialog";
import { ErrorNote } from "@/ui/ErrorNote";
import { BilibiliQrLogin } from "./BilibiliQrLogin";
import { ImportErrorNote } from "./ImportRepair";
import { useImportActions } from "./importStages";

/** 分享文案里的 b23.tv 短链码（只认字母数字，后端再校验一遍）。 */
function shortLinkCode(text: string) {
  return text.trim().match(/(?:^|[\s】])https?:\/\/b23\.tv\/([A-Za-z0-9]{1,32})(?=[?/#\s，。！？）]|$)/i)?.[1];
}

/** 分享文案、链接、BV 号都认；b23.tv 短链请后端展开（只问 b23.tv、不跟随跳转）。认不出返回 null。 */
async function videoLink(text: string): Promise<string | null> {
  const code = bilibiliShare(text) ? undefined : shortLinkCode(text);
  const link = code ? await ipc.onlineStudy.resolveShort(code) : text;
  return (link && bilibiliShare(link)?.url.href) || null;
}

/** 同一个视频的第几 P。 */
function partUrl(link: string, part: number) {
  const url = new URL(link);
  if (part > 1) url.searchParams.set("p", String(part));
  else url.searchParams.delete("p");
  return url.href;
}
const partOf = (link: string) => Number(new URL(link).searchParams.get("p")) || 1;

/**
 * B 站在线学习：贴链接、点「导入」，取 B 站字幕整理成课程里的一讲，视频不下载；没有字幕就识别声音。
 * 不止一 P 的先问一句要不要都导入。字幕文件只在 B 站给不了字幕（要登录、没有、没连上）时才摆出来。
 */
export function BilibiliOnlineDialog({
  courseId,
  initialLink = "",
  onClose,
  onImported,
  returnFocusRef,
}: {
  courseId: string;
  initialLink?: string;
  onClose: () => void;
  onImported?: () => void;
  returnFocusRef: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const imports = useImportActions();
  const shell = useOptionalShell();
  const [link, setLink] = useState(initialLink);
  const formId = useId();
  const linkRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const create = useMutation({
    mutationFn: async ({ subtitle, single }: { subtitle?: File; single?: boolean }) => {
      const url = await videoLink(link);
      if (!url) return null;
      // 讲名留空：后端用 B 站上的标题，多 P 的带上这一 P 自己的名字。
      return { url, ...(await imports.createLecture(courseId, { url, title: "", single }, subtitle)) };
    },
    onSuccess: (result) => {
      if (result?.video) void client.invalidateQueries({ queryKey: qk.videos.all() });
    },
  });
  const result = create.data;
  const status = result === null ? "badLink" : result?.status;
  const existing = status === "exists" ? result?.video : null;
  /** 这门课里还没有的那几 P。 */
  const missing = result?.missingParts ?? [];

  function finish() {
    onImported?.();
    onClose();
  }

  function run(choice: { subtitle?: File; single?: boolean } = {}) {
    create.mutate(choice, {
      onSuccess: (done) => {
        if (done?.status === "created") finish();
      },
    });
  }

  // 几 P 一起要的排进下载队列，一 P 一 P 取，占位卡先摆在课程里。
  const importParts = useMutation({
    mutationFn: (url: string) =>
      imports.enqueue(
        courseId,
        missing.map(({ part, title }) => ({ url: partUrl(url, part), title, subtitleOnly: true })),
      ),
    onSuccess: (jobs) => {
      useDownloads.getState().addMany(jobs);
      finish();
    },
  });
  const busy = create.isPending || importParts.isPending;

  function openExisting() {
    if (!existing) return;
    onClose();
    usePlayer.getState().requestOpenAt(existing.id, readPlaybackProgress(existing.id).positionSec * 1000);
  }

  const message =
    status === "badLink"
      ? t("bilibiliOnline.invalidLink")
      : status === "exists"
        ? [
            t("bilibiliOnline.exists"),
            missing.length > 0 ? t("bilibiliOnline.partsLeft", { count: missing.length }) : "",
          ].join(t("common.sentenceSep"))
        : status === "needLogin"
          ? t("onlineLecture.needLogin")
          : status === "noSubtitle"
            ? t(isMobile() ? "onlineLecture.noSubtitleMobile" : "onlineLecture.noSubtitle")
            : status === "manyParts"
              ? t(missing.length === result?.partCount ? "bilibiliOnline.manyParts" : "bilibiliOnline.moreParts", {
                  count: missing.length,
                })
              : null;

  return (
    <Modal
      open
      locked={busy}
      title={t("bilibiliOnline.title")}
      description={t("bilibiliOnline.hint")}
      initialFocusRef={linkRef}
      onOpenChange={(open) => { if (!open) onClose(); }}
      returnFocusTo={() => returnFocusRef.current}
    >
      <div className="mt-4 space-y-3">
        <form
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            if (link.trim() && !busy) run();
          }}
        >
          <input
            ref={linkRef}
            aria-label={t("bilibiliOnline.link")}
            placeholder={t("bilibiliOnline.link")}
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm text-[var(--text-strong)] outline-none placeholder:text-[var(--text-faint)]"
            value={link}
            disabled={busy}
            onChange={(event) => {
              setLink(event.target.value);
              create.reset();
              importParts.reset();
            }}
          />
        </form>
        {message && <p role="status" className="text-sm leading-relaxed text-[var(--text-muted)]">{message}</p>}
        {status === "needLogin" && <BilibiliQrLogin onLoggedIn={() => run()} />}
        {create.isError && (
          <ImportErrorNote
            source="bilibili"
            error={create.error}
            retry={() => run(create.variables)}
            onRetry={() => run(create.variables)}
          />
        )}
        {importParts.isError && (
          <ErrorNote error={importParts.error} onRetry={() => importParts.mutate(importParts.variables)} />
        )}
        <SavedLinks courseId={courseId} />
        <input
          ref={fileRef}
          type="file"
          hidden
          aria-label={t("onlineLecture.useFile")}
          // iOS 按 UTI 过滤，不认识 .srt / .vtt 会把文件全置灰；手机上不限类型，交给后端判断。
          accept={isMobile() ? undefined : SUBTITLE_ACCEPT}
          onChange={(event) => {
            const file = event.target.files?.[0];
            // 同一个文件再选一次也要触发。
            event.target.value = "";
            if (file) run({ subtitle: file });
          }}
        />
        <div className="flex flex-wrap justify-end gap-2">
          <div className="mr-auto flex flex-wrap gap-2 empty:hidden">
            {(status === "needLogin" || status === "noSubtitle" || create.isError) && (
              <Button size="sm" variant="outline" onClick={() => fileRef.current?.click()}>
                {t("onlineLecture.useFile")}
              </Button>
            )}
            {status === "noSubtitle" && shell && !isMobile() && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  onClose();
                  shell.openSettingsCategory("asr");
                }}
              >
                {t("errors.fixAsr")}
              </Button>
            )}
          </div>
          <Button size="sm" variant="outline" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          {existing && result && missing.length > 0 && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => importParts.mutate(result.url)}>
              {t("bilibiliOnline.importRest", { count: missing.length })}
            </Button>
          )}
          {existing ? (
            <Button size="sm" variant="primary" disabled={busy} onClick={openExisting}>{t("onlineLecture.open")}</Button>
          ) : status === "manyParts" && result ? (
            <>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => run({ single: true })}>
                {t("bilibiliOnline.importOne", { part: partOf(result.url) })}
              </Button>
              <Button size="sm" variant="primary" disabled={busy} onClick={() => importParts.mutate(result.url)}>
                {t("bilibiliOnline.importAll", { count: missing.length })}
              </Button>
            </>
          ) : (
            <Button size="sm" variant="primary" type="submit" form={formId} disabled={!link.trim() || busy}>
              {create.isPending
                ? t(create.variables.subtitle ? "onlineLecture.readingFile" : "onlineLecture.fetching")
                : t("bilibiliOnline.import")}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}

/** 没起名字的旧链接，名字就是 BV 号：不拿它当讲名，换成 B 站上的标题。 */
const savedTitle = (entry: OnlineVideo) => {
  const bvid = bilibiliVideoKey(entry.url)?.split(":")[0];
  return bvid && entry.title.includes(bvid) ? undefined : entry.title;
};

const dismissedKey = (courseId: string) => `bili.savedLinks.${courseId}`;
function readDismissed(courseId: string) {
  try {
    return Number(localStorage.getItem(dismissedKey(courseId))) || 0;
  } catch {
    return 0;
  }
}

/**
 * 以前这里只存链接（可能还记了笔记）：没整理成讲次的，问一次要不要都导入。
 * 点了「不用」只是不再问，链接和笔记都留着，命令面板照样搜得到。
 */
function SavedLinks({ courseId }: { courseId: string }) {
  const { t } = useTranslation();
  const imports = useImportActions();
  const [dismissed, setDismissed] = useState(() => readDismissed(courseId));
  const saved = useQuery({
    queryKey: onlineStudyQuery(courseId),
    queryFn: () => ipc.onlineStudy.list(courseId),
  }).data;
  const videos = useQuery(queries.videos(courseId)).data;
  const rest = saved && videos
    ? saved.filter((entry) => entry.updated_at > dismissed && !lectureOf(videos, entry.url))
    : [];

  function dismiss() {
    const latest = Math.max(...rest.map((entry) => entry.updated_at));
    setDismissed(latest);
    try {
      localStorage.setItem(dismissedKey(courseId), String(latest));
    } catch {
      // 记不下就下次再问一遍。
    }
  }

  const importAll = useMutation({
    mutationFn: () =>
      imports.enqueue(courseId, rest.map((entry) => ({ url: entry.url, title: savedTitle(entry), subtitleOnly: true }))),
    onSuccess: (jobs) => {
      useDownloads.getState().addMany(jobs);
      dismiss();
    },
  });

  if (importAll.data) {
    return (
      <p role="status" className="text-xs text-[var(--text-muted)]">
        {t("bilibiliOnline.savedQueued", { count: importAll.data.length })}
      </p>
    );
  }
  if (rest.length === 0) return null;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-1 text-xs text-[var(--text-muted)]">
        <span className="min-w-[14em] flex-1">{t("bilibiliOnline.savedLinks", { count: rest.length })}</span>
        <Button size="sm" variant="ghost" disabled={importAll.isPending} onClick={() => importAll.mutate()}>
          {t("bilibiliOnline.importSaved")}
        </Button>
        <Button size="sm" variant="ghost" disabled={importAll.isPending} onClick={dismiss}>
          {t("bilibiliOnline.skipSaved")}
        </Button>
      </div>
      {importAll.isError && <ErrorNote className="mt-2" error={importAll.error} onRetry={() => importAll.mutate()} />}
    </div>
  );
}
