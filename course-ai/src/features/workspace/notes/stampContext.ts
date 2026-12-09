import type { QueryClient } from "@tanstack/react-query";
import { qk } from "@/lib/queryKeys";
import { sentenceAt } from "@/lib/sentencePause";
import { localDate, type StampContext } from "@/lib/stampTemplate";
import type { Chapter, TranscriptSegment, Video } from "@/lib/types";

/**
 * 模板里要用的这一刻的内容，从已经在缓存里的数据取（播放器和课程页早就取过了），
 * 不为插一行字再发请求；取不到的就空着。
 */
export function stampContext(client: QueryClient, videoId: string, ms: number, now = new Date()): StampContext {
  let title: string | null = null;
  for (const [, videos] of client.getQueriesData<Video[]>({ queryKey: qk.videos.all() })) {
    const found = Array.isArray(videos) ? videos.find((video) => video.id === videoId) : undefined;
    if (found) {
      title = found.title;
      break;
    }
  }
  const chapters = client.getQueryData<Chapter[]>(qk.artifact("chapters", videoId)) ?? [];
  const chapter =
    [...chapters].sort((a, b) => a.start_ms - b.start_ms).filter((item) => item.start_ms <= ms).pop()?.title ?? null;
  const segments = client.getQueryData<TranscriptSegment[]>(qk.transcripts(videoId)) ?? [];
  const sentence = sentenceAt([...segments].sort((a, b) => a.start_ms - b.start_ms), ms)?.text ?? null;
  return { ms, title, chapter, sentence, date: localDate(now) };
}
