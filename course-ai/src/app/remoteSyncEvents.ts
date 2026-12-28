import { listen } from "@tauri-apps/api/event";
import type { QueryClient } from "@tanstack/react-query";
import { ipc, type RemoteSyncRunState } from "@/lib/ipc";
import { queries } from "@/lib/queries";
import { hydratePlaybackProgress } from "@/lib/playback";

let started = false;

/**
 * 网盘同步把别的设备的改动并进了本地库：界面上的课程、笔记、复习卡、进度全部重新读一遍。
 * 应用回到前台时也催后台同步一轮（在手机上看完一节回到电脑，进度马上过来）。
 */
export function startRemoteSyncListener(queryClient: QueryClient) {
  if (started) return;
  started = true;
  void listen<number>("remote-sync:applied", () => {
    void queryClient.invalidateQueries();
    void hydratePlaybackProgress();
  }).catch(() => {});
  // 每一轮开始、结束都报一次：主界面的「同步」按钮跟着转、换上新的时间。结束后整份重读，
  // 免得一次更早发出去、晚回来的读取把「正在同步」又写回去。
  void listen<RemoteSyncRunState>("remote-sync:status", ({ payload }) => {
    const { queryKey } = queries.remoteSyncStatus();
    queryClient.setQueryData(queryKey, (current) => current && { ...current, state: payload });
    if (!payload.running) void queryClient.invalidateQueries({ queryKey });
  }).catch(() => {});
  // 并进了别的设备的大模型配置：助手的模型选择这些也重新读。设置页自己听这个事件。
  void listen("remote-sync:llm", () => void queryClient.invalidateQueries()).catch(() => {});
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void ipc.remoteSync.nudge().catch(() => {});
    });
  }
}
