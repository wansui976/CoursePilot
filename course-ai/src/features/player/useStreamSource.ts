import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { errorText } from "@/lib/errors";
import { ipc } from "@/lib/ipc";
import {
  persistStreamQuality,
  pickQuality,
  startQuality,
  streamEntry,
  streamManifest,
  STREAM_SCHEME,
  type StreamEntry,
} from "@/lib/onlineStream";

type Shaka = typeof import("shaka-player/dist/shaka-player.dash-es2021.js").default;
type ShakaPlayer = InstanceType<Shaka["Player"]>;

/** 先缓冲出这么多秒，网络抖一下不至于停。 */
const BUFFER_AHEAD_S = 30;
/** 取不到数据、但缓冲里还有得放时，隔这么久再试。 */
const RETRY_S = 5;
/** 引擎落位没成会每 0.1 秒再试，等它试过再动。 */
const SETTLE_MS = 300;

export interface StreamQualities {
  /** 能选的清晰度，清晰的在前。 */
  options: number[];
  current: number;
  select: (quality: number) => void;
}

/** 最近一次没取到数据的原因（后端写好的中文），出了错摆给用户看。 */
const problems = new Map<string, string>();

/** 正在放的几份清单，引擎照地址来取。 */
const manifests = new Map<string, string>();

let loading: Promise<Shaka> | null = null;

/** 播放引擎约 570KB，第一次放在线视频时才载入。 */
function loadShaka(): Promise<Shaka> {
  loading ??= import("shaka-player/dist/shaka-player.dash-es2021.js").then(
    ({ default: shaka }) => {
      // 只补 MSE 和解码能力查询这两样，不用 installAll：它连画中画、加密播放一起改。
      shaka.polyfill.MediaSource.install();
      shaka.polyfill.MediaCapabilities.install();
      shaka.net.NetworkingEngine.registerScheme(STREAM_SCHEME, (uri, request) =>
        shaka.util.AbortableOperation.notAbortable(readTrack(shaka, uri, request.headers)),
      );
      return shaka;
    },
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

/** 引擎要的清单、画面或声音的某一段（请求头里写着字节范围，去后端取）。 */
async function readTrack(shaka: Shaka, uri: string, headers: Record<string, string>) {
  const [videoId, track] = uri.slice(`${STREAM_SCHEME}://`.length).split("/");
  const range = /^bytes=(\d+)-(\d+)$/.exec(headers.Range ?? "");
  try {
    let data: ArrayBuffer;
    if (range) {
      data = await ipc.onlineStudy.streamBytes(videoId, track, Number(range[1]), Number(range[2]));
      problems.delete(videoId);
    } else {
      const manifest = manifests.get(uri);
      if (!manifest) throw new Error(`no range for ${uri}`);
      data = new TextEncoder().encode(manifest).buffer;
    }
    return { uri, originalUri: uri, data, headers: {}, status: 200, originalRequest: null } as never;
  } catch (error) {
    problems.set(videoId, errorText(error));
    const { Severity, Category, Code } = shaka.util.Error;
    throw new shaka.util.Error(Severity.RECOVERABLE, Category.NETWORK, Code.HTTP_ERROR, uri, error);
  }
}

/**
 * 在线视频（`lib/onlineStream` 给的播放地址）接到 `<video>` 上。别的播放地址不动它，返回 null。
 *
 * `mountKey` 是 `<video>` 重挂用的 key；`startAt` 按总时长（秒）答从第几秒放起；`limit` 给小窗用，
 * 画面小、不必取高清；放不下去时 `onProblem` 说原因（空串 = 说不清）。
 */
export function useStreamSource(
  ref: RefObject<HTMLVideoElement | null>,
  src: string,
  {
    mountKey,
    startAt,
    limit = Infinity,
    onProblem,
  }: {
    mountKey: string;
    startAt: (duration: number) => number;
    limit?: number;
    onProblem: (problem: string) => void;
  },
): StreamQualities | null {
  const [state, setState] = useState<{ key: string; options: number[]; current: number } | null>(null);
  const playerRef = useRef<ShakaPlayer | null>(null);
  const latest = useRef({ onProblem, startAt });
  useEffect(() => {
    latest.current = { onProblem, startAt };
  });

  useEffect(() => {
    const entry = streamEntry(src);
    const video = ref.current;
    if (!entry || !video) return;
    let disposed = false;
    let player: ShakaPlayer | null = null;
    problems.delete(entry.videoId);
    const fail = (error: unknown) => {
      if (disposed) return;
      const { code, data } = error as { code?: number; data?: unknown[] };
      console.warn("online stream", code ?? error, data);
      latest.current.onProblem(problems.get(entry.videoId) ?? "");
    };
    void (async () => {
      const [shaka, preferred] = await Promise.all([loadShaka(), startQuality()]);
      if (disposed) return;
      player = new shaka.Player();
      player.addEventListener("error", (event) => {
        const { detail } = event as unknown as { detail: InstanceType<Shaka["util"]["Error"]> };
        // 断了一下网、缓冲里还有得放：不打断，过几秒接着取。
        const starving = video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA;
        if (detail.category === shaka.util.Error.Category.NETWORK && !starving) {
          player?.retryStreaming(RETRY_S);
          return;
        }
        fail(detail);
      });
      await player.attach(video);
      if (disposed) return;
      const wanted = Math.min(limit, preferred);
      player.configure({
        // 清晰度由用户定，不跟着网速跳；开头也照选的那一档放。
        abr: {
          enabled: false,
          useNetworkInformation: false,
          defaultBandwidthEstimate: Number.MAX_SAFE_INTEGER,
          restrictions: { maxBandwidth: bandwidthOf(entry, wanted) },
        },
        streaming: { bufferingGoal: BUFFER_AHEAD_S },
      });
      const manifest = `${STREAM_SCHEME}://${entry.videoId}/manifest`;
      manifests.set(manifest, streamManifest(entry));
      const start = latest.current.startAt(entry.stream.durationMs / 1000);
      // 引擎只认载入时给的开头。载入这一两秒里又点了别处的（播放器已经写进 currentTime），
      // 等引擎落好位再跳过去。
      video.addEventListener(
        "loadedmetadata",
        () => {
          const wanted = video.currentTime;
          if (Math.abs(wanted - start) < 0.5) return;
          window.setTimeout(() => {
            if (!disposed) video.currentTime = wanted;
          }, SETTLE_MS);
        },
        { once: true },
      );
      await player.load(manifest, start, "application/dash+xml");
      if (disposed) return;
      // 这个 WebView 解不了的已经被引擎去掉了。
      const tracks = player.getVariantTracks();
      const options = tracks.map((track) => Number(track.originalVideoId)).sort((a, b) => b - a);
      const current = Number(tracks.find((track) => track.active)?.originalVideoId ?? options[0]);
      playerRef.current = player;
      setState({ key: mountKey, options, current });
    })().catch(fail);
    return () => {
      disposed = true;
      if (playerRef.current === player) playerRef.current = null;
      void player?.destroy();
    };
  }, [ref, src, mountKey, limit]);

  const select = useCallback(
    (quality: number) => {
      persistStreamQuality(quality);
      const player = playerRef.current;
      const track = player?.getVariantTracks().find((item) => Number(item.originalVideoId) === quality);
      if (!player || !track) return;
      // 换掉还没放到的那些，留两秒把切换接上。
      player.selectVariantTrack(track, true, 2);
      setState((current) => current && { ...current, current: quality });
    },
    [],
  );
  return state?.key === mountKey ? { options: state.options, current: state.current, select } : null;
}

/** 一开始放哪一档：引擎挑码率最高的，所以把上限定在想要的那一档（画面加声音）。 */
function bandwidthOf({ stream }: StreamEntry, wanted: number): number {
  const quality = pickQuality(stream.video.map((track) => track.quality), wanted);
  const track = stream.video.find((item) => item.quality === quality);
  return track ? Math.max(1, track.bandwidth) + (stream.audio ? Math.max(1, stream.audio.bandwidth) : 0) : Infinity;
}
