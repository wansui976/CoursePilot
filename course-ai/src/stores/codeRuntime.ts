import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { ipc } from "@/lib/ipc";
import type { CodeRuntimeStatus } from "@/lib/ipc";
import { isMobile } from "@/lib/platform";

type DownloadEvent = { received: number; total: number; done: boolean; error: string | null };

interface CodeRuntimeState {
  /** 还没问到、或这里不能跑代码时是 null。 */
  status: CodeRuntimeStatus | null;
  /** Python 环境、几个包下到几成（0～1）；没在下是 null。 */
  progress: number | null;
  error: string | null;
  /** 第一次用到时问一次；之后只在下载、删除后重看。 */
  load: () => Promise<void>;
  refresh: () => Promise<void>;
  /** 下 Python 环境（装过就跳过）和点了名的几个包。下完返回 true；失败的原因在 `error` 里。 */
  download: (packages?: string[]) => Promise<boolean>;
  /** `packagesOnly`：只删那几个包。 */
  remove: (packagesOnly?: boolean) => Promise<void>;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

let loading: Promise<void> | null = null;

/** 本机跑代码的环境：能不能跑、Python 装了没有。笔记里的代码块各有自己的 React 根，用不了 Query。 */
export const useCodeRuntime = create<CodeRuntimeState>((set, get) => ({
  status: null,
  progress: null,
  error: null,
  load: () => {
    if (isMobile()) return Promise.resolve();
    loading ??= (async () => {
      try {
        await listen<DownloadEvent>("code-python:download", ({ payload }) => {
          set({ progress: payload.done ? null : payload.total > 0 ? payload.received / payload.total : 0 });
          if (payload.done) void get().refresh();
        });
        await get().refresh();
      } catch {
        // 问不到就当不能跑：代码块照旧只能复制。下次用到再问。
        loading = null;
      }
    })();
    return loading;
  },
  refresh: async () => {
    const status = await ipc.code.status();
    set({ status: status?.supported ? status : null });
  },
  download: async (packages = []) => {
    set({ error: null, progress: get().progress ?? 0 });
    try {
      await ipc.code.downloadPython(packages);
      await get().refresh();
      return true;
    } catch (error) {
      set({ error: errorText(error) });
      return false;
    } finally {
      set({ progress: null });
    }
  },
  remove: async (packagesOnly = false) => {
    set({ error: null });
    try {
      await ipc.code.removePython(packagesOnly);
    } catch (error) {
      set({ error: errorText(error) });
    }
    await get().refresh();
  },
}));
