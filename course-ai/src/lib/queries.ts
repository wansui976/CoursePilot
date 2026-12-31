import { queryOptions } from "@tanstack/react-query";
import { ipc } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";

/**
 * 被多处组件共同读取的查询。同一份缓存只该有一种取法：键、取数函数和轮询策略
 * 集中在这里，调用方按需展开再补 `staleTime` / `enabled` 这类观察者级选项。
 * 只有一个读取点的查询留在组件里，用 `qk` 取键即可。
 */
export const queries = {
  courses: () =>
    queryOptions({ queryKey: qk.courses(), queryFn: ipc.courses.list }),

  folders: (courseId: string | null) =>
    queryOptions({
      queryKey: qk.folders(courseId),
      queryFn: () => ipc.folders.list(courseId!),
      enabled: !!courseId,
    }),

  /** 多设备同步开没开、上次什么时候同步过。只读本机，断网时也照样读得出来。 */
  remoteSyncStatus: () =>
    queryOptions({
      queryKey: qk.remoteSync(),
      queryFn: () => ipc.remoteSync.status(),
      networkMode: "always",
    }),

  /** 考试日：学习面板的「考试倒数」和课桌的小黑板共用一份（后端已按日期排好）。 */
  examPlans: () =>
    queryOptions({ queryKey: qk.examPlans(), queryFn: () => ipc.examPlans.list() }),

  /** 哪几场考试有考纲（考试倒数每行、课程知识页页头）。 */
  syllabusBriefs: () =>
    queryOptions({ queryKey: qk.syllabus.briefs(), queryFn: () => ipc.syllabus.briefs() }),

  /** 一场考试的考纲对照：对照页、考试倒数那一行、模拟考、知识点页「下一步」共用一份。 */
  syllabus: (examPlanId: string | null | undefined) =>
    queryOptions({
      queryKey: qk.syllabus.one(examPlanId ?? ""),
      queryFn: () => ipc.syllabus.get(examPlanId!),
      enabled: !!examPlanId,
    }),

  /** 在线看的讲次存在本机的那几份：存、删之后各自作废这份缓存。 */
  offlineLectures: () =>
    queryOptions({
      queryKey: qk.offlineLectures.list(),
      queryFn: () => ipc.onlineStudy.offline.list(),
      staleTime: Infinity,
    }),

  /** 在 B 站搜视频。收起再展开不重搜：每问一次都算进 B 站的风控。 */
  bilibiliSearch: (query: string) =>
    queryOptions({
      queryKey: qk.bilibiliSearch(query),
      queryFn: () => ipc.tools.searchBilibili(query),
      staleTime: 30 * 60_000,
      gcTime: 30 * 60_000,
      retry: false,
    }),

  /** 一门课每个知识点的掌握依据。 */
  conceptMastery: (courseId: string) =>
    queryOptions({
      queryKey: qk.srs.conceptMastery.course(courseId),
      queryFn: () => ipc.srs.conceptMastery(courseId),
    }),

  /** 一门课的知识点（名字、别名）：笔记互链和改考纲对应时挑。 */
  courseConcepts: (courseId: string | null) =>
    queryOptions({
      queryKey: qk.courseConcepts(courseId ?? ""),
      queryFn: () => ipc.concepts.list(courseId!),
      enabled: !!courseId,
    }),

  videos: (courseId: string | null) =>
    queryOptions({
      queryKey: qk.videos.list(courseId),
      queryFn: () => ipc.videos.list(courseId!),
      enabled: !!courseId,
    }),

  /** 这一讲的代码（「更多 → 代码」）：有没有这个页签、页面本身都看它。 */
  lectureCode: (videoId: string) =>
    queryOptions({ queryKey: qk.lectureCode(videoId), queryFn: () => ipc.code.lecture(videoId) }),

  /** 讲稿在 ASR 跑完前是空的：空时每 2 秒轮询，拿到内容就停。 */
  transcripts: (videoId: string) =>
    queryOptions({
      queryKey: qk.transcripts(videoId),
      queryFn: () => ipc.transcripts.list(videoId),
      refetchInterval: (query) =>
        query.state.data && query.state.data.length > 0 ? false : 2000,
    }),

  chapters: (videoId: string) =>
    queryOptions({
      queryKey: qk.artifact("chapters", videoId),
      queryFn: () => ipc.ai.getChapters(videoId),
    }),
  summary: (videoId: string) =>
    queryOptions({
      queryKey: qk.artifact("summary", videoId),
      queryFn: () => ipc.ai.getSummary(videoId),
    }),
  notes: (videoId: string) =>
    queryOptions({
      queryKey: qk.artifact("notes", videoId),
      queryFn: () => ipc.ai.getNotes(videoId),
    }),
  quiz: (videoId: string) =>
    queryOptions({
      queryKey: qk.artifact("quiz", videoId),
      queryFn: () => ipc.ai.getQuiz(videoId),
    }),
};
