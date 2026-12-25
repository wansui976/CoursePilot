import { durableStorage } from "@/lib/durableStore";

const key = (videoId: string, snippetId: string) => `course-ai-code-draft:${videoId}:${snippetId}`;

/** 「跟着敲」里自己敲的代码，只在本机；要留着就「存进笔记」。 */
export function readCodeDraft(videoId: string, snippetId: string): string {
  try {
    const saved: unknown = JSON.parse(durableStorage.getItem(key(videoId, snippetId)) ?? "null");
    const code = (saved as { code?: unknown } | null)?.code;
    return typeof code === "string" ? code : "";
  } catch {
    return "";
  }
}

export function writeCodeDraft(videoId: string, snippetId: string, code: string) {
  try {
    if (code) durableStorage.setItem(key(videoId, snippetId), JSON.stringify({ code }));
    else durableStorage.removeItem(key(videoId, snippetId));
  } catch {
    // 存不下就只在这次打开时留着。
  }
}
