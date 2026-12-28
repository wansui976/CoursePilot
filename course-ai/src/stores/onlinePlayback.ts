import { create } from "zustand";
import { errorText } from "@/lib/errors";
import { ipc } from "@/lib/ipc";
import { canPlayStreams, streamSource } from "@/lib/onlineStream";

/**
 * 在线看的 B 站讲次现在怎么放：应用自己的播放器（own），还是 B 站的（embed：电脑上是外链播放器，
 * 手机上是 B 站 App）。
 * 舞台和它上面那一条都要看，所以放在这里。没记着就是还没点播放。
 */
export interface OnlinePlayback {
  mode: "loading" | "own" | "embed";
  /** 给应用自己的播放器的地址。 */
  src: string | null;
  /** 登录 B 站才有的清晰度编号；没有就是登录也不会更清楚。 */
  loginQuality: number | null;
  /** 没能用应用的播放器放的原因。 */
  problem: string | null;
}

export const useOnlinePlayback = create<{ byId: Record<string, OnlinePlayback> }>(() => ({ byId: {} }));

const put = (videoId: string, playback: OnlinePlayback) =>
  useOnlinePlayback.setState((state) => ({ byId: { ...state.byId, [videoId]: playback } }));

/** 只认最近一次：还在问的时候又点了别的，迟到的结果不要。 */
const turns = new Map<string, number>();
function nextTurn(videoId: string): number {
  const turn = (turns.get(videoId) ?? 0) + 1;
  turns.set(videoId, turn);
  return turn;
}

const EMBED: OnlinePlayback = { mode: "embed", src: null, loginQuality: null, problem: null };

/** 没点播放时是 undefined。这台设备不能自己放的，一律用 B 站的。 */
export function onlineMode(playback: OnlinePlayback | undefined): OnlinePlayback["mode"] | undefined {
  return canPlayStreams() ? playback?.mode : "embed";
}

/**
 * 问 B 站要画面和声音，准备用应用自己的播放器放；要不到就用 B 站的。
 * `keep`：正放着（登录后换清晰度、重新连接），新的来了再换，没要到就接着放原来的。
 */
export async function openOnline(videoId: string, { keep = false } = {}): Promise<void> {
  const turn = nextTurn(videoId);
  const before = useOnlinePlayback.getState().byId[videoId];
  if (!keep) put(videoId, { mode: "loading", src: null, loginQuality: null, problem: null });
  try {
    const stream = await ipc.onlineStudy.stream(videoId);
    if (turns.get(videoId) !== turn) return;
    put(videoId, {
      mode: "own",
      src: streamSource(videoId, stream),
      loginQuality: stream.loginQuality,
      problem: null,
    });
  } catch (error) {
    if (turns.get(videoId) === turn && (!keep || !before)) put(videoId, { ...EMBED, problem: errorText(error) });
  }
}

/** 用户选了 B 站自己的播放器。 */
export function switchToEmbed(videoId: string) {
  nextTurn(videoId);
  put(videoId, EMBED);
}

/** 重新打开这一讲：上次没放成的不算数，再试一次。 */
export function forgetFailedPlayback(videoId: string) {
  const { byId } = useOnlinePlayback.getState();
  if (!byId[videoId] || byId[videoId].mode === "own") return;
  const { [videoId]: _, ...rest } = byId;
  useOnlinePlayback.setState({ byId: rest });
}
