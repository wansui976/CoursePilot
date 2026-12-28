import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AudioLines, Pause, PictureInPicture2, Play } from "lucide-react";
import { isMobile } from "@/lib/platform";
import type { GestureHint } from "./playerPrefs";

/** 播放器舞台上的浮层：纯展示，状态都在 VideoPlayer。 */

/** 纯音频源的舞台卡片。pointer-events:none：点按/双击/手势照常落到 <video> 上。 */
export function AudioStage({ playing }: { playing: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="ca-audio-stage" aria-hidden="true">
      <div className="ca-audio-art">
        <AudioLines className="h-12 w-12" />
      </div>
      <div className="ca-audio-eq" data-playing={playing || undefined}>
        <i />
        <i />
        <i />
        <i />
        <i />
      </div>
      <span className="ca-audio-label">{t("videoPlayer.audioOnly")}</span>
    </div>
  );
}

/** 视频弹进画中画小窗后，原处留一块黑板色的底，写着在小窗里放，给一个「回到这里」。 */
export function PipStage({ onReturn }: { onReturn: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-[var(--surface-stage)] text-center">
      <PictureInPicture2 aria-hidden="true" className="h-8 w-8 text-white/60" />
      <p className="px-4 font-[family-name:var(--font-app)] text-sm text-white/75">
        {t("videoPlayer.pipPlaying")}
      </p>
      <button
        type="button"
        onClick={onReturn}
        className="ca-touch-44 rounded-md border border-white/25 px-3 py-1.5 text-sm text-white hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        {t("videoPlayer.pipReturn")}
      </button>
    </div>
  );
}

/** 顶部一枚小胶囊：智能倍速、跳停顿的即时提示。 */
export function StageNotice({ children, align }: { children: string; align: "center" | "right" }) {
  return (
    <div
      aria-live="polite"
      className={`pointer-events-none absolute top-6 z-20 rounded-full bg-[var(--surface-stage-overlay)] px-3 py-1 text-xs font-medium text-white ${
        align === "right" ? "right-4" : "left-1/2 -translate-x-1/2"
      }`}
    >
      {children}
    </div>
  );
}

/** 带一个按钮的提示（精华版跳过后的「撤回」、快放时的「这段有用」）。按钮要能点，所以不穿透。 */
export function StageActionNotice({
  text,
  actionLabel,
  onAction,
  onDismiss,
}: {
  text: string;
  actionLabel: string;
  onAction: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      aria-live="polite"
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className="absolute left-1/2 top-6 z-30 flex max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-2 rounded-full bg-[var(--surface-stage-overlay)] py-1 pl-3 pr-1 text-xs font-medium text-white"
    >
      <span className="min-w-0 truncate">{text}</span>
      <button
        type="button"
        onClick={onAction}
        className="ca-touch-44 flex-none rounded-full bg-white/15 px-2.5 py-0.5 hover:bg-white/25"
      >
        {actionLabel}
      </button>
      <button
        type="button"
        aria-label={t("common.close")}
        onClick={onDismiss}
        className="ca-touch-44 grid h-5 w-5 flex-none place-items-center rounded-full text-white/60 hover:text-white"
      >
        ×
      </button>
    </div>
  );
}

export function GestureHintOverlay({ hint }: { hint: GestureHint }) {
  const { t } = useTranslation();
  return (
    <div
      aria-label={t("videoPlayer.gestureOverlay")}
      className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-[var(--surface-stage-scrim)] text-white"
    >
      <div className="rounded-lg bg-[var(--surface-stage-overlay)] px-4 py-2 text-sm font-medium">
        {hint.kind === "brightness" &&
          t("videoPlayer.brightnessPercent", { percent: (hint.value * 100).toFixed(0) })}
        {hint.kind === "volume" &&
          t("videoPlayer.volumePercent", { percent: (hint.value * 100).toFixed(0) })}
        {hint.kind === "scrub" && t("videoPlayer.scrubbing")}
        {hint.kind === "rate" && t("videoPlayer.fastForwarding", { rate: hint.value })}
        {hint.kind === "rewind" && t("videoPlayer.rewinding")}
      </div>
    </div>
  );
}

export type TranscodeStatus = { state: string; percent: number };

/**
 * 画面放不出来时的说明：不透明地盖满整个舞台。底下的封面、「板书」和控制栏这时都用不上，
 * 半透明叠着会糊成一团（手机上舞台只有 160px 高）。
 */
function StageFailure({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div
      role="alert"
      // 手机左上角的返回键压在它上面（所以层级不能高过 .ca-back-fab）：文字从返回键右边起。
      className="absolute inset-0 z-10 flex overflow-y-auto bg-[var(--surface-stage)] py-3 pl-14 pr-5 text-left text-white sm:px-6"
    >
      <div className="m-auto flex w-full max-w-md flex-col gap-2">
        <p className="font-[family-name:var(--font-display)] text-[length:var(--fs-card-title)] font-medium">{title}</p>
        {children}
      </div>
    </div>
  );
}

const failureTextClass = "text-xs leading-relaxed text-white/70";
const failureActionClass =
  "ca-touch-44 self-start rounded-md bg-white/15 px-2.5 py-1 text-xs font-medium text-white hover:bg-white/20";

/** `ipc.videos.codec` 的特殊返回值：库里记着本机文件，文件却不在了（不是编码问题）。 */
export const MISSING_VIDEO_FILE = "missing";

/** 解码失败：说清原因（哪种编码），本机能转码时显示进度与重试。 */
export function DecodeFailureCard({
  codec,
  transcode,
  onRetryTranscode,
  onReopen,
  onOpenNative,
}: {
  /** 空串 = 还在查编码；"unknown" = 查不到。 */
  codec: string;
  transcode: TranscodeStatus | null;
  onRetryTranscode: () => void;
  /** 转码已完成但播放器还是没打开：重挂 <video> 再试一次。 */
  onReopen: () => void;
  /** Android：换系统播放器打开。 */
  onOpenNative?: () => void;
}) {
  const { t } = useTranslation();
  if (codec === MISSING_VIDEO_FILE) {
    return (
      <StageFailure title={t("videoPlayer.fileMissingTitle")}>
        <p className={failureTextClass}>{t("videoPlayer.fileMissingBody")}</p>
      </StageFailure>
    );
  }
  // 转码完成 → 换源；换过还是打不开就落到 stuck，给一个能点的出口，
  // 不能只留一句「正在打开」把人晾在那儿。
  const reopenable = transcode?.state === "stuck";
  return (
    <StageFailure title={t("videoPlayer.decodeFailedTitle")}>
      <p className={failureTextClass}>
        {transcode?.state === "running"
          ? t("videoPlayer.transcoding", { percent: transcode.percent })
          : transcode?.state === "done"
            ? t("videoPlayer.transcodeDone")
            : transcode?.state === "stuck"
              ? t("videoPlayer.transcodeStuck")
              : transcode?.state === "failed"
                ? t("videoPlayer.transcodeFailed")
                : codec && codec !== "unknown"
                  ? t("videoPlayer.decodeFailedCodec", { codec })
                  : t("videoPlayer.decodeFailedGeneric")}
      </p>
      {transcode?.state === "running" && (
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={transcode.percent}
          className="h-1 w-full overflow-hidden rounded-full bg-white/15"
        >
          <div
            className="h-full rounded-full bg-white/80 transition-[width] duration-300"
            style={{ width: `${transcode.percent}%` }}
          />
        </div>
      )}
      {(transcode?.state === "failed" || reopenable) && (
        <button type="button" onClick={reopenable ? onReopen : onRetryTranscode} className={failureActionClass}>
          {reopenable ? t("videoPlayer.transcodeReopen") : t("videoPlayer.transcodeRetry")}
        </button>
      )}
      {onOpenNative && (
        <button type="button" onClick={onOpenNative} className={failureActionClass}>
          {t("videoPlayer.openInExo")}
        </button>
      )}
    </StageFailure>
  );
}

/** 边看边传（局域网里的电脑、网盘）一直没有数据过来，或者转发断了：说清楚是哪一头、
 * 最近一次出了什么错（手机上看不到日志），给一个「重新连接」（重新找一遍电脑、换条新连接）。 */
export function StreamStalledCard({
  kind,
  problem,
  onReconnect,
  onGiveUp,
}: {
  kind: "lan" | "drive" | "bilibili";
  /** 媒体服务记下的最近一次转发问题；空串 = 没有记录（只是一直等不到数据）。 */
  problem: string;
  onReconnect: () => void;
  /** 从 B 站放不了时，换用它自己的播放器（手机上是 B 站 App）。 */
  onGiveUp?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <StageFailure title={t("videoPlayer.streamStalledTitle")}>
      <p className={failureTextClass}>
        {kind === "lan"
          ? t("videoPlayer.streamStalledLan")
          : kind === "drive"
            ? t("videoPlayer.streamStalledDrive")
            : t("videoPlayer.streamStalledBilibili")}
      </p>
      {problem && (
        <p className="break-words text-[length:var(--fs-2xs)] leading-relaxed text-white/55">
          {t("videoPlayer.streamStalledDetail", { problem })}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={onReconnect} className={failureActionClass}>
          {t("videoPlayer.streamReconnect")}
        </button>
        {onGiveUp && (
          <button type="button" onClick={onGiveUp} className={failureActionClass}>
            {t(isMobile() ? "bilibiliOnline.play" : "onlineLecture.useEmbed")}
          </button>
        )}
      </div>
    </StageFailure>
  );
}

/** 点画面 / 空格切换播放时，画面中央闪一下播放或暂停图标（YouTube 式）。 */
export function PlayFlash({ kind, onDone }: { kind: "play" | "pause"; onDone: () => void }) {
  return (
    <div
      aria-hidden="true"
      className="ca-play-flash pointer-events-none absolute left-1/2 top-1/2 z-20 flex h-16 w-16 items-center justify-center rounded-full bg-black/55 text-white"
      onAnimationEnd={onDone}
    >
      {kind === "play" ? (
        <Play className="h-7 w-7 translate-x-0.5 fill-current" />
      ) : (
        <Pause className="h-7 w-7 fill-current" />
      )}
    </div>
  );
}
