import { isBilibiliUrl } from "@/lib/sourceUrl";
import type { Video } from "@/lib/types";

export const engineKey = "coursepilot.android.engine";
export function readEngine() {
  try {
    return localStorage.getItem(engineKey) ?? "web";
  } catch {
    return "web";
  }
}

type Source = Pick<Video, "source_type" | "source_uri" | "bilibili_cid" | "file_path">;
export function preferNative(mode: string, source?: Source) {
  if (mode === "force") return true;
  if (!source || mode !== "auto") return false;
  const uri = source.source_uri ?? "";
  return source.source_type !== "bilibili" && !source.bilibili_cid &&
    !isBilibiliUrl(uri) && !/bilibili|b23\.tv|bilivideo|\bBV[0-9a-z]{10}/i.test(uri + " " + source.file_path);
}
