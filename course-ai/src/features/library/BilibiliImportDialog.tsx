import { ImportErrorNote } from "./ImportRepair";
import { useImportActions } from "./importStages";
import { ChevronRight } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { useRef, useState, type RefObject } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Select } from "@/ui/select";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/ui/button";
import { clearImportProbeCache, probeImport } from "@/lib/importProbeCache";
import { ipc } from "@/lib/ipc";
import type { ProbeResult } from "@/lib/types";
import type { RequestHeaders } from "@/lib/ipc/types";
import { Modal } from "@/ui/dialog";
import { bilibiliVideoUrl, isBilibiliUrl, isXiaoePageUrl, needsHlsCredentials } from "@/lib/sourceUrl";
import { XiaoeImportGuide } from "./XiaoeImportGuide";
import { BilibiliQrLogin } from "./BilibiliQrLogin";
import { useDownloads } from "@/stores/downloads";
import { looksLikeCookieError } from "@/lib/bilibiliCookies";

type Step = "url" | "cookie" | "probing" | "confirm";
type ImportRequest = {
  useSub: boolean;
  quality?: number;
  subLang?: string;
  autocorrect: boolean;
  /** 只取字幕、不下载视频：建一讲在线看的。 */
  subtitleOnly?: boolean;
};

/** 与 WebDAV 导入等对话框同一种输入框：聚焦时一圈焦点色，而不只是换边框色。 */
const FIELD =
  "w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm text-[var(--text-strong)] outline-none transition-colors placeholder:text-[var(--text-faint)] hover:border-[var(--border-strong)] focus-visible:border-[var(--focus-ring)] focus-visible:ring-[3px] focus-visible:ring-[color-mix(in_srgb,var(--focus-ring)_22%,transparent)]";
const FIELD_LABEL = "mb-1 block text-xs text-[var(--text-muted)]";

export function BilibiliImportDialog({
  courseId,
  onClose,
  initialUrl = "",
  returnFocusRef,
}: {
  courseId: string;
  onClose: () => void;
  initialUrl?: string;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const imports = useImportActions();
  const restoreFocusRef = useRef<HTMLElement | null>(
    typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const [step, setStep] = useState<Step>("url");
  const [url, setUrl] = useState(initialUrl);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  // 小鹅通等防盗链站点：用户从浏览器复制的请求头与 HLS 解密用的 userId。
  const [cookie, setCookie] = useState("");
  const [referer, setReferer] = useState("");
  const [userId, setUserId] = useState("");
  const [titleOverride, setTitleOverride] = useState("");
  // B站登录态：探测本身拿不到 ai-zh 时，用它区分「视频没字幕」和「登录过期」。
  const [loggedIn, setLoggedIn] = useState<boolean | null>(null);
  const [quality, setQuality] = useState<number | undefined>(undefined);
  const [subLang, setSubLang] = useState<string | undefined>(undefined);
  // 本次导入是否对字幕做 AI 纠错；探测成功后用全局设置初始化为默认值。
  const [autocorrect, setAutocorrect] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  // cookie 步骤是「首次缺失」还是「登录态失效需重导」，用于切换引导文案。
  const [cookieReason, setCookieReason] = useState<"missing" | "expired">(
    "missing",
  );


  const requestHeaders = (): RequestHeaders | undefined => {
    const trimmedCookie = cookie.trim();
    const trimmedReferer = referer.trim();
    if (!trimmedCookie && !trimmedReferer) return undefined;
    return {
      ...(trimmedCookie ? { cookie: trimmedCookie } : {}),
      ...(trimmedReferer ? { referer: trimmedReferer } : {}),
    };
  };

  const runProbe = async () => {
    setError(null);
    setStep("probing");
    try {
      const target = url.trim();
      const [r, login] = await Promise.all([
        probeImport(target, {
          headers: requestHeaders(),
          userId: userId.trim() || undefined,
        }),
        isBilibiliUrl(target)
          ? ipc.tools.bilibiliLoginState().catch(() => null)
          : Promise.resolve(null),
      ]);
      setProbe(r);
      setLoggedIn(login);
      setQuality(r.qualities[0]);
      const def =
        r.tracks.find((t) => !t.auto && t.lang.startsWith("zh")) ??
        r.tracks.find((t) => t.lang === "ai-zh") ??
        r.tracks[0];
      setSubLang(def?.lang);
      // 纠错勾选默认值取全局设置（未设置视为开，与流水线一致）。
      const globalAutocorrect = await ipc.settings
        .get("subtitle_autocorrect")
        .catch(() => null);
      setAutocorrect(globalAutocorrect !== "false");
      setStep("confirm");
    } catch (e) {
      setLoggedIn(null);
      const msg = String(e);
      // cookie 过期/风控（如 HTTP 412）：回到 cookie 步骤引导重新导出导入。
      if (looksLikeCookieError(msg)) {
        setError(msg);
        setCookieReason("expired");
        setStep("cookie");
      } else {
        setError(msg);
        setStep("url");
      }
    }
  };

  const pickCookie = async () => {
    if (preparing) return;
    setError(null);
    setPreparing(true);
    try {
      const file = await open({
        multiple: false,
        pickerMode: "document",
        filters: [{ name: "cookies.txt", extensions: ["txt"] }],
      });
      if (!file || Array.isArray(file)) return;
      await ipc.tools.setBilibiliCookies(file);
      clearImportProbeCache();
      await runProbe();
    } catch (e) {
      setError(String(e));
      setStep("cookie");
    } finally {
      setPreparing(false);
    }
  };

  // 扫码登录成功：后端已存好 cookies，直接接着探测。
  const afterQrLogin = () => {
    setError(null);
    void runProbe();
  };

  const startUrl = async () => {
    if (preparing) return;
    setError(null);
    setPreparing(true);
    try {
      // 只有确实导入了 cookies.txt（文件存在且非空）才放行；否则先引导导入，
      // 避免设置里残留旧路径却在下载时报 412。
      // 只有 B 站需要登录态；YouTube、播客等其他站点直接探测。
      const needsCookies =
        isBilibiliUrl(url) && !(await ipc.tools.hasBilibiliCookies());
      if (needsCookies) {
        setCookieReason("missing");
        setStep("cookie");
      } else {
        await runProbe();
      }
    } catch (e) {
      setError(String(e));
      setStep("url");
    } finally {
      setPreparing(false);
    }
  };

  const importMutation = useMutation({
    mutationFn: async (request: ImportRequest) => {
      setError(null);
      const headers = requestHeaders();
      const trimmedUserId = userId.trim();
      const jobs = await imports.enqueue(courseId, [
        {
          url: url.trim(),
          title: titleOverride.trim() || probe?.title,
          ...(request.subtitleOnly ? { subtitleOnly: true } : {}),
          maxHeight: request.quality,
          subLang: request.useSub ? request.subLang : undefined,
          // 纠错偏好只对带字幕导入有意义；不带字幕不写偏好（保持 NULL）。
          subtitleAutocorrect: request.useSub
            ? request.autocorrect
            : undefined,
          ...(headers ? { headers } : {}),
          ...(trimmedUserId ? { userId: trimmedUserId } : {}),
          // 下完要不要立刻处理，按设置「导入后立刻处理」。
        },
      ]);
      useDownloads.getState().addMany(jobs);
    },
    onSuccess: () => {
      onClose();
    },
    onError: (e) => {
      const msg = String(e);
      setError(msg);
      // 下载阶段的 412 / 需要登录，同样引导重新导入 cookies。
      // （入队本身不联网，这里主要覆盖探测后凭证过期的情况。）
      if (looksLikeCookieError(msg)) {
        setCookieReason("expired");
        setStep("cookie");
      }
    },
  });

  const closeBlocked =
    preparing || step === "probing" || importMutation.isPending;

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      locked={closeBlocked}
      title={t("bilibiliImport.title")}
      titleClassName="mb-3"
      overlayTestId="bilibili-import-overlay"
      returnFocusTo={() => returnFocusRef?.current ?? restoreFocusRef.current}
    >

      {step === "url" && (
        <div className="space-y-3">
          <input
            aria-label={t("bilibiliImport.linkLabel")}
            autoFocus
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-input)] px-3 py-2 text-sm outline-none focus:border-[var(--focus-ring)]"
            placeholder={t("bilibiliImport.linkPlaceholder")}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
          {/* 小鹅通指引：还没贴链接、或贴的是课程页（导入不了）时出现；贴了 m3u8 直链就不再占地方。 */}
          {(!url.trim() || isXiaoePageUrl(url)) && (
            <XiaoeImportGuide pageLink={isXiaoePageUrl(url)} />
          )}
          {needsHlsCredentials(url) && !isXiaoePageUrl(url) && (
            // 只有 m3u8 / 小鹅通链接才用得上这几格；默认展开，标题一眼看出要填什么。
            <details open className="group rounded-[var(--r-md)] border border-[var(--border-faint)] bg-[var(--surface-card)]">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2.5 text-[length:var(--fs-sm)] font-medium text-[var(--text-strong)] [&::-webkit-details-marker]:hidden">
                <ChevronRight
                  aria-hidden="true"
                  className="h-3.5 w-3.5 flex-none text-[var(--text-muted)] transition-transform group-open:rotate-90"
                />
                {t("bilibiliImport.advanced")}
              </summary>
              <div className="space-y-3 border-t border-[var(--border-faint)] px-3 pb-3 pt-2.5">
                <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                  {t("bilibiliImport.advancedHint")}
                </p>
                <label className="block">
                  <span className={FIELD_LABEL}>{t("bilibiliImport.cookieLabel")}</span>
                  <textarea
                    rows={2}
                    className={`${FIELD} resize-y`}
                    placeholder={t("bilibiliImport.cookiePlaceholder")}
                    spellCheck={false}
                    value={cookie}
                    onChange={(e) => setCookie(e.target.value)}
                  />
                </label>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block min-w-0">
                    <span className={FIELD_LABEL}>{t("bilibiliImport.refererLabel")}</span>
                    <input
                      className={FIELD}
                      inputMode="url"
                      spellCheck={false}
                      placeholder={t("bilibiliImport.refererPlaceholder")}
                      value={referer}
                      onChange={(e) => setReferer(e.target.value)}
                    />
                  </label>
                  <label className="block min-w-0">
                    <span className={FIELD_LABEL}>{t("bilibiliImport.userIdLabel")}</span>
                    <input
                      className={`${FIELD} font-[family-name:var(--font-mono)]`}
                      spellCheck={false}
                      placeholder={t("bilibiliImport.userIdPlaceholder")}
                      value={userId}
                      onChange={(e) => setUserId(e.target.value)}
                    />
                  </label>
                </div>
                <label className="block">
                  <span className={FIELD_LABEL}>{t("bilibiliImport.titleLabel")}</span>
                  <input
                    className={FIELD}
                    placeholder={t("bilibiliImport.titlePlaceholder")}
                    value={titleOverride}
                    onChange={(e) => setTitleOverride(e.target.value)}
                  />
                </label>
              </div>
            </details>
          )}
          {error && <ImportErrorNote source={isBilibiliUrl(url) ? "bilibili" : "remote"} error={error} retry={startUrl} onRetry={() => void startUrl()} />}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={closeBlocked}
              onClick={onClose}
            >
              {t("bilibiliImport.cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              // 小鹅通课程页本身导入不了：按上面的步骤换成 m3u8 直链再继续。
              disabled={!url.trim() || preparing || isXiaoePageUrl(url)}
              onClick={startUrl}
            >
              {preparing ? t("bilibiliImport.checking") : t("bilibiliImport.next")}
            </Button>
          </div>
        </div>
      )}

      {step === "cookie" && (
        <div className="space-y-3 text-sm text-[var(--text-muted)]">
          {cookieReason === "expired" ? (
            <p>
              <Trans i18nKey="bilibiliImport.cookieExpired" components={{ b: <b /> }} />
            </p>
          ) : (
            <p>{t("bilibiliImport.cookieNeeded")}</p>
          )}
          <BilibiliQrLogin onLoggedIn={afterQrLogin} />
          <p className="text-xs font-medium text-[var(--text-muted)]">
            {t("bilibiliQrLogin.orCookieFile")}
          </p>
          <ol className="list-decimal space-y-1 pl-5 text-xs leading-relaxed">
            <li>
              {t("bilibiliImport.chromeExtension")}
              <b className="text-[var(--text-strong)]">
                {" "}
                Get cookies.txt LOCALLY{" "}
              </b>
            </li>
            <li>{t("bilibiliImport.cookieStep1")}</li>
            <li>{t("bilibiliImport.cookieStep2")}</li>
          </ol>
          {error && <ImportErrorNote source={isBilibiliUrl(url) ? "bilibili" : "remote"} error={error} retry={startUrl} login={() => setStep("cookie")} onRetry={() => void pickCookie()} />}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={closeBlocked}
              onClick={() => setStep("url")}
            >
              {t("bilibiliImport.back")}
            </Button>
            <Button size="sm" disabled={preparing} onClick={pickCookie}>
              {preparing ? t("bilibiliImport.importing") : t("bilibiliImport.selectCookies")}
            </Button>
          </div>
        </div>
      )}

      {step === "probing" && (
        <p role="status" aria-live="polite" className="py-6 text-center text-sm text-[var(--text-muted)]">
          {t("bilibiliImport.probing")}
        </p>
      )}

      {step === "confirm" && probe && (
        <div className="space-y-4">
          <p className="text-xs text-[var(--text-faint)]">{probe.title}</p>

          {loggedIn === false && (
            <div
              role="status"
              className="rounded-lg border border-[var(--status-warn)] bg-[var(--status-warn-bg)] p-2 text-xs leading-relaxed text-[var(--status-warn)]"
            >
              <p>{t("bilibiliImport.loginExpired")}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  className="ca-touch-44"
                  disabled={preparing}
                  onClick={() => {
                    setError(null);
                    setCookieReason("expired");
                    setStep("cookie");
                  }}
                >
                  {t("bilibiliQrLogin.scanToRelogin")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="ca-touch-44"
                  disabled={preparing}
                  onClick={pickCookie}
                >
                  {preparing
                    ? t("bilibiliImport.importing")
                    : t("bilibiliImport.selectCookies")}
                </Button>
              </div>
            </div>
          )}

          <fieldset>
            <legend className="mb-1 text-xs font-medium text-[var(--text-muted)]">
              {t("bilibiliImport.quality")}
            </legend>
            <div className="flex flex-wrap gap-1.5">
              {probe.qualities.length === 0 && (
                <span className="text-xs text-[var(--text-faint)]">
                  {t("bilibiliImport.bestAvailable")}
                </span>
              )}
              {probe.qualities.map((q) => (
                <label
                  key={q}
                  className={`ca-touch-44 inline-flex cursor-pointer items-center rounded px-2 py-1 text-xs focus-within:outline-none focus-within:ring-2 focus-within:ring-[var(--focus-ring)] ${quality === q ? "bg-[var(--accent-weak-2)] text-[var(--accent-text)]" : "bg-[var(--surface-card-hover)]"}`}
                >
                  <input
                    type="radio"
                    name="bilibili-quality"
                    value={q}
                    checked={quality === q}
                    onChange={() => setQuality(q)}
                    className="sr-only"
                  />
                  {q}P
                </label>
              ))}
            </div>
          </fieldset>

          {probe.tracks.length > 0 ? (
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-[var(--text-muted)]">
                {t("bilibiliImport.subtitleDetected")}
              </span>
              <Select value={subLang} onChange={(e) => setSubLang(e.target.value)}>
                {probe.tracks.map((t) => (
                  <option key={t.lang} value={t.lang}>
                    {t.name}
                    {t.auto ? "（AI）" : ""}
                  </option>
                ))}
              </Select>
            </label>
          ) : (
            <p className="text-xs text-[var(--text-faint)]">
              {loggedIn === false
                ? t("bilibiliImport.subtitleNeedsLogin")
                : t("bilibiliImport.noSubtitle")}
            </p>
          )}
          {probe.tracks.length > 0 && (
            <div>
              <label className="mt-2 flex items-center gap-2 text-xs text-[var(--text-normal)]">
                <input
                  type="checkbox"
                  checked={autocorrect}
                  onChange={(e) => setAutocorrect(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[var(--accent,#888)]"
                />
                {t("bilibiliImport.aiCorrection")}
              </label>
              <p className="mt-1 text-xs text-[var(--text-faint)]">
                {t("bilibiliImport.aiCorrectionNote")}
              </p>
            </div>
          )}

          {error && <ImportErrorNote source={isBilibiliUrl(url) ? "bilibili" : "remote"} error={error} retry={() => importMutation.variables && importMutation.mutate(importMutation.variables)} />}
          <div className="flex flex-wrap justify-end gap-2">
            {/* 只要字幕的那一讲在 B 站看：短链接（b23.tv）认不出是哪个视频，不给。 */}
            {probe.tracks.length > 0 && bilibiliVideoUrl(url) && (
              <Button
                size="sm"
                variant="outline"
                className="mr-auto"
                title={t("onlineLecture.subtitleOnlyHint")}
                disabled={importMutation.isPending}
                onClick={() => importMutation.mutate({ useSub: true, subLang, autocorrect, subtitleOnly: true })}
              >
                {t("onlineLecture.subtitleOnlyShort")}
              </Button>
            )}
            {probe.tracks.length > 0 && (
              <Button
                size="sm"
                variant="outline"
                disabled={importMutation.isPending}
                onClick={() =>
                  importMutation.mutate({
                    useSub: false,
                    quality: quality ?? probe.qualities[0],
                    subLang,
                    autocorrect,
                  })
                }
              >
                {t("bilibiliImport.skipSubtitle")}
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              disabled={importMutation.isPending}
              onClick={() =>
                importMutation.mutate({
                  useSub: probe.tracks.length > 0,
                  quality: quality ?? probe.qualities[0],
                  subLang,
                  autocorrect,
                })
              }
            >
              {importMutation.isPending
                ? t("bilibiliImport.queuing")
                : probe.tracks.length > 0
                  ? t("bilibiliImport.downloadWithSub")
                  : t("bilibiliImport.download")}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
