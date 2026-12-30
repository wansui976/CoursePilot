/** 课程库：课程、视频与回收站。 */
import { invoke } from "./invoke";
import type { CourseCover, CoverKind } from "../coverKind";
import type { CropStatus } from "../blackBars";
import type { SkipRange } from "../silenceSkip";
import type {
  Course,
  CourseColor,
  Folder,
  ItemRef,
  SearchResult,
  GlobalSearchHit,
  RelinkResult,
  TrashedVideo,
  Video,
  VideoListItem,
} from "../types";
import type {
  BatchImport,
  ImportStages,
  FolderVideo,
  OnlineLectureResult,
  OfflineCopy,
  OnlineStream,
  Subscription,
} from "./types";

/** 导入本地文件时的两样选择：处理步骤（不给就按设置）、放进课程的哪个文件夹（不给就是根目录）。 */
export type ImportOptions = { importStages?: ImportStages; folderId?: string | null };

export const subscriptions = {
  /**
   * 订阅一个合集 / 播放列表：`baseline` 是订阅时已有各集的地址，之后只导入新出现的，
   * 放进 `folderId` 那个文件夹（不给就是课程根目录）；`subtitleOnly` 是只取字幕、不下载视频。
   */
  create: (
    courseId: string,
    url: string,
    title: string,
    baseline: string[],
    { folderId, subtitleOnly = false }: { folderId?: string | null; subtitleOnly?: boolean } = {},
  ): Promise<Subscription> =>
    invoke("cmd_create_subscription", {
      courseId,
      folderId,
      url,
      title,
      baseline,
      autoProcess: true,
      subtitleOnly,
    }),
  list: (courseId: string): Promise<Subscription[]> =>
    invoke("cmd_list_subscriptions", { courseId }),
  remove: (id: string): Promise<void> => invoke("cmd_delete_subscription", { id }),
  /** 立即检查，返回本次导入的集数。 */
  check: (id: string): Promise<number> => invoke("cmd_check_subscription", { id }),
};

export const courses = {
  list: (): Promise<Course[]> => invoke("cmd_list_courses"),
  create: (name: string, rootPath: string): Promise<Course> =>
    invoke("cmd_create_course", { name, rootPath }),
  delete: (id: string): Promise<void> => invoke("cmd_delete_course", { id }),
  rename: (id: string, name: string): Promise<void> =>
    invoke("cmd_rename_course", { id, name }),
  relinkRoot: (courseId: string, newRoot: string): Promise<RelinkResult> =>
    invoke("cmd_relink_course_root", { courseId, newRoot }),
  // 手动排序：orderedIds 须为全部课程 id 的新顺序。
  reorder: (orderedIds: string[]): Promise<void> =>
    invoke("cmd_reorder_courses", { orderedIds }),
  setColor: (id: string, color: CourseColor | null): Promise<void> =>
    invoke("cmd_set_course_color", { id, color }),
  /** 存下来的黑板封面（AI 判断的或手动选的）。 */
  covers: (): Promise<CourseCover[]> => invoke("cmd_course_covers"),
  /** 让 AI 看课程名和视频标题判断封面；已有结果时直接返回。force = 用户要求重新判断，结果算作用户的选择。 */
  classifyCover: (courseId: string, force = false): Promise<CourseCover> =>
    invoke("cmd_classify_course_cover", { courseId, force }),
  /** 手动选封面学科（会同步到其它设备）。 */
  setCoverKind: (courseId: string, kind: CoverKind): Promise<CourseCover> =>
    invoke("cmd_set_course_cover_kind", { courseId, kind }),
};

export const folders = {
  list: (courseId: string): Promise<Folder[]> => invoke("cmd_list_folders", { courseId }),
  create: (courseId: string, parentId: string | null, name: string): Promise<Folder> =>
    invoke("cmd_create_folder", { courseId, parentId, name }),
  rename: (id: string, name: string): Promise<void> => invoke("cmd_rename_folder", { id, name }),
  setColor: (id: string, color: CourseColor | null): Promise<void> =>
    invoke("cmd_set_folder_color", { id, color }),
  /** 连同子文件夹一起删；里面的视频进回收站。 */
  delete: (id: string): Promise<void> => invoke("cmd_delete_folder", { id }),
  /** 移到目标课程的某一层（null = 根目录），排在该层最后；可跨课程。 */
  move: (courseId: string, folderId: string | null, items: ItemRef[]): Promise<void> =>
    invoke("cmd_move_items", { courseId, folderId, items }),
  /** 拖动排序：items 须为该层现有的全部子项的新顺序。 */
  reorder: (courseId: string, folderId: string | null, items: ItemRef[]): Promise<void> =>
    invoke("cmd_reorder_container", { courseId, folderId, items }),
  /** 在所有课程里搜标题、笔记和文稿（命令面板用；至少两个字，最多 40 条）。 */
  searchAll: (query: string): Promise<GlobalSearchHit[]> => invoke("cmd_search_all", { query }),
  /** 在课程的某一层（含子文件夹；null = 整门课）里搜标题和笔记，设置打开时也搜文稿。 */
  search: (courseId: string, folderId: string | null, query: string): Promise<SearchResult> =>
    invoke("cmd_search_course", { courseId, folderId, query }),
};

export const videos = {
  list: (courseId: string): Promise<VideoListItem[]> =>
    invoke("cmd_list_videos", { courseId }),
  addLocal: (
    courseId: string,
    filePath: string,
    durationMs?: number | null,
    options: ImportOptions = {},
  ): Promise<Video> => invoke("cmd_add_local_video", { courseId, filePath, durationMs, ...options }),
  // 枚举目录顶层的视频文件（自然序）。
  scanFolder: (dir: string): Promise<FolderVideo[]> =>
    invoke("cmd_scan_folder", { dir }),
  // 批量导入本地视频（幂等：已导入的文件跳过）。返回新增/既有的视频，以及没导进来的文件和原因。
  addLocalBatch: (courseId: string, paths: string[], options: ImportOptions = {}): Promise<BatchImport> =>
    invoke("cmd_add_local_batch", { courseId, paths, ...options }),
  ensurePlayable: (videoId: string): Promise<string> =>
    invoke("cmd_ensure_playable", { videoId }),
  // 查询黑边探测结果：已测过返回 insets；没测过后台起任务并返回 detecting=true（轮询等结果）。
  ensureCrop: (videoId: string): Promise<CropStatus> =>
    invoke("cmd_ensure_crop", { videoId }),
  // 离开视频时停掉它的黑边探测：探测要解码正片三处，切走了就没人要这个结果，
  // 留着只会和下一个视频的起播抢磁盘。
  cancelCropDetect: (videoId: string): Promise<void> =>
    invoke("cmd_cancel_crop_detect", { videoId }),
  mediaUrl: (videoId: string): Promise<string> =>
    invoke("cmd_media_url", { videoId }),
  // 视频轨的编码四字码（avc1 / hvc1 / av01 …）。只在播放失败后问一次，用来解释原因。
  codec: (videoId: string): Promise<string | null> =>
    invoke("cmd_video_codec", { videoId }),
  // 本机记着的文件（或转过码的那份）还在不在。不在时工作台去网盘、局域网里另找。
  filePresent: (videoId: string): Promise<boolean> =>
    invoke("cmd_video_file_present", { videoId }),
  // 端上转码进度（只 iOS 有）：idle / running / done / failed。
  transcodeStatus: (videoId: string): Promise<{ state: string; percent: number }> =>
    invoke("cmd_transcode_status", { videoId }),
  startTranscode: (videoId: string): Promise<{ state: string; percent: number }> =>
    invoke("cmd_start_transcode", { videoId }),
  // 原始二进制（后端 ipc::Response），不是 JSON 数字数组。
  cover: (videoId: string): Promise<ArrayBuffer> =>
    invoke("cmd_video_cover", { videoId }),
  updateTitle: (id: string, title: string): Promise<Video> =>
    invoke("cmd_update_video_title", { id, title }),
  /** 文稿页「没拿到字幕」的说明点掉后不再显示。 */
  dismissSubtitleMissing: (videoId: string): Promise<void> =>
    invoke("cmd_dismiss_subtitle_missing", { videoId }),
  delete: (id: string): Promise<void> => invoke("cmd_delete_video", { id }),
  restore: (id: string): Promise<void> => invoke("cmd_restore_video", { id }),
  purge: (id: string): Promise<void> => invoke("cmd_purge_video", { id }),
  // 可跳过的停顿区间。首次调用会扫一遍音轨（只解码音频），之后直接读库。
  skips: (videoId: string): Promise<SkipRange[]> =>
    invoke("cmd_video_skips", { videoId }),
};

export const trash = {
  list: (): Promise<TrashedVideo[]> => invoke("cmd_list_trash"),
  // 清空回收站，返回清除数量。
  purgeAll: (): Promise<number> => invoke("cmd_purge_trash"),
};

/** B 站在线学习里存的一个视频（分 P）：链接、名字、起播时间和带时间的笔记。 */
export interface OnlineNote {
  ms: number;
  text: string;
}

export interface OnlineVideo {
  /** 「课程 id:BV 号:分 P」 */
  id: string;
  course_id: string;
  /** 规范写法：https://www.bilibili.com/video/BV…（分 P 不是 1 时带 ?p=N） */
  url: string;
  title: string;
  start_ms: number | null;
  notes: OnlineNote[];
  created_at: number;
  updated_at: number;
}

export interface OnlineNoteHit {
  id: string;
  course_id: string;
  course_name: string;
  url: string;
  title: string;
  ms: number;
  snippet: string;
}

/** B 站在线学习：不下载，只存链接和边看边记的笔记（进多设备同步）。 */
export const onlineStudy = {
  resolveShort: (code: string): Promise<string | null> =>
    invoke("cmd_online_study_resolve_short", { code }),
  list: (courseId: string): Promise<OnlineVideo[]> =>
    invoke("cmd_online_study_list", { courseId }),
  remove: (id: string): Promise<void> => invoke("cmd_online_study_delete", { id }),
  search: (query: string): Promise<OnlineNoteHit[]> =>
    invoke("cmd_online_study_search", { query }),
  /**
   * 不下载视频，整理成一讲：取 B 站字幕（给了 subtitle 就用这份字幕文件，B 站没有就识别它的声音），
   * 接着生成章节、摘要、笔记。登录才给字幕、不止一 P 要先问一句，都不算出错，看返回的 status；
   * single 是答了「只要链接上的这一 P」。
   */
  createLecture: async (
    courseId: string,
    link: { url: string; title: string; single?: boolean },
    subtitle?: Blob,
    folderId?: string | null,
  ): Promise<OnlineLectureResult> => {
    const bytes = subtitle ? Array.from(new Uint8Array(await subtitle.arrayBuffer())) : null;
    return invoke("cmd_create_online_lecture", { courseId, folderId, ...link, subtitle: bytes });
  },
  /** 在应用自己的播放器里放：带上登录过的账号，问 B 站要画面和声音。 */
  stream: (videoId: string): Promise<OnlineStream> => invoke("cmd_online_stream", { videoId }),
  /** 取画面或声音的一段字节（两头都含）。 */
  streamBytes: (videoId: string, track: string, start: number, end: number): Promise<ArrayBuffer> =>
    invoke("cmd_online_stream_bytes", { videoId, track, start, end }),
  /** 存到本机（手机上），没网也能放。 */
  offline: {
    /** 存完才返回；用户停了返回 false。 */
    save: (videoId: string, quality: number): Promise<boolean> =>
      invoke("cmd_online_offline_save", { videoId, quality }),
    stop: (videoId: string): Promise<void> => invoke("cmd_online_offline_stop", { videoId }),
    list: (): Promise<OfflineCopy[]> => invoke("cmd_online_offline_list"),
    /** 不给 videoId 就是全部。 */
    remove: (videoId?: string): Promise<void> => invoke("cmd_online_offline_remove", { videoId }),
  },
};
