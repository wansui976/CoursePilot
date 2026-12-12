import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ipc } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";

/** 一个视频的首帧封面：url 是 object URL；settled 为 true 表示问过了（取到或取不到）。 */
export type VideoCoverState = { url: string | null; settled: boolean };

const COVER_KEY = qk.videoCover("")[0];

/** 字节转成 object URL 后直接存进 Query 缓存：已经取过的封面第一次渲染就有图，
 *  不用先挂一层「等 effect 建 URL」；也只留一份 Blob，不再另存一份原始字节。 */
async function fetchCoverUrl(videoId: string): Promise<string | null> {
  const data: ArrayBuffer | ArrayLike<number> | null = await ipc.videos.cover(videoId);
  if (!data) return null;
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : Uint8Array.from(data);
  if (bytes.byteLength === 0 || typeof URL.createObjectURL !== "function") return null;
  return URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }));
}

/** 缓存里的封面被换掉（重新取到）或回收（gcTime 到期）时撤销旧的 object URL。 */
const watchedClients = new WeakSet<QueryClient>();
function revokeReplacedCovers(client: QueryClient) {
  if (watchedClients.has(client)) return;
  watchedClients.add(client);
  const live = new Map<string, string>();
  client.getQueryCache().subscribe((event) => {
    if (event.query.queryKey[0] !== COVER_KEY) return;
    const hash = event.query.queryHash;
    const data: unknown = event.type === "removed" ? null : event.query.state.data;
    const url = typeof data === "string" ? data : null;
    const previous = live.get(hash);
    if (previous === url) return;
    if (previous) URL.revokeObjectURL(previous);
    if (url) live.set(hash, url);
    else live.delete(hash);
  });
}

/** 视频封面（首帧）。enabled 为 false 时不去要，但缓存里已经有的照样给。 */
export function useVideoCover(videoId: string, enabled = true): VideoCoverState {
  const client = useQueryClient();
  const { data, status } = useQuery({
    queryKey: qk.videoCover(videoId),
    queryFn: () => {
      revokeReplacedCovers(client);
      return fetchCoverUrl(videoId);
    },
    staleTime: Infinity,
    gcTime: 30 * 60_000,
    retry: false,
    enabled,
  });
  return { url: data ?? null, settled: status !== "pending" };
}

/** 视频封面（首帧）的 object URL；还没取到或没有封面时为 null。
 *  走 Query 缓存（staleTime: Infinity）：首页 ↔ 工作台切换整区重挂时，
 *  封面直接取缓存，不再每次全量走一遍 IPC。 */
export function useVideoCoverUrl(videoId: string, enabled = true): string | null {
  return useVideoCover(videoId, enabled).url;
}
