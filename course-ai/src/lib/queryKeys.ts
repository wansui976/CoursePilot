/**
 * 全部 React Query 缓存键的唯一出处。
 *
 * 键的形状就是缓存契约：`invalidateQueries` 按前缀匹配，`qk.videos.all()` 会连带
 * 失效所有 `qk.videos.list(courseId)`。改动形状前先确认没有调用方依赖旧前缀。
 * 带 `all()` 的分组表示「这个前缀本身会被拿来整组失效」。
 */

/** 后端流水线里会产出、并按 `[产物名, videoId]` 缓存的 AI 产物（与后端 TRACKED_ARTIFACTS 一致）。 */
export type ArtifactKind = "chapters" | "summary" | "notes" | "quiz" | "mindmap" | "highlights";

export const qk = {
  courses: () => ["courses"] as const,
  courseCovers: () => ["course-covers"] as const,
  /** 设置 → 关于的诊断信息。 */
  diagnostics: () => ["diagnostics"] as const,
  /** 考试日（考试倒数、课桌小黑板）。 */
  examPlans: () => ["exam-plans"] as const,
  syllabus: {
    briefs: () => ["syllabus-briefs"] as const,
    all: () => ["syllabus"] as const,
    one: (examPlanId: string) => ["syllabus", examPlanId] as const,
    preview: (text: string) => ["syllabus-preview", text] as const,
  },
  /** 设置 → 大模型：提议把本机小模型写的重写一遍，和正在重写时的进度。 */
  localRewrite: {
    offer: () => ["local-rewrite", "offer"] as const,
    progress: () => ["local-rewrite", "progress"] as const,
  },
  /** 多设备同步的状态（主界面的「同步」按钮；后台每同步一轮由 `app/remoteSyncEvents` 更新）。 */
  remoteSync: () => ["remote-sync-status"] as const,
  /** 用户自己定义的助手技能。 */
  assistantSkills: () => ["assistant-skills"] as const,
  assistantMemories: () => ["assistant-memories"] as const,
  weather: (latitude: number, longitude: number) => ["weather", latitude, longitude] as const,
  noteAnnotations: (videoId: string) => ["note-annotations", videoId] as const,
  /** 进度条直尺上的铅笔记号：单独一份笔记读数，每次笔记存好就重读，不去碰笔记面板自己的缓存。 */
  noteStamps: (videoId: string) => ["note-stamps", videoId] as const,
  folders: (courseId: string | null) => ["folders", courseId] as const,
  search: {
    all: () => ["course-search"] as const,
    query: (courseId: string | null, folderId: string | null, query: string) =>
      ["course-search", courseId, folderId, query] as const,
  },
  /** 在线看的讲次存在本机的那几份；save 是「存到本机」这个任务。 */
  offlineLectures: {
    list: () => ["offline-lectures"] as const,
    save: (videoId: string) => ["offline-save", videoId] as const,
  },
  /** 在 B 站搜视频（考纲里课上没讲的）。 */
  bilibiliSearch: (query: string) => ["bilibili-search", query] as const,
  /** 搜索时是否也搜文稿（设置项 search_transcripts）。 */
  searchTranscripts: () => ["setting", "search_transcripts"] as const,
  videos: {
    all: () => ["videos"] as const,
    list: (courseId: string | null) => ["videos", courseId] as const,
  },
  processingVideos: () => ["processing-videos"] as const,
  /** 语音识别是否配好 + 设置「导入后立刻处理」（处理队列、设置里的提示用）。 */
  autoProcessReadiness: () => ["auto-process-readiness"] as const,
  recentProcessed: () => ["recent-processed"] as const,
  aiUsage: {
    all: () => ["ai-usage"] as const,
    video: (videoId: string) => ["ai-usage", "video", videoId] as const,
  },
  pipelineJobs: (videoId: string) => ["pipeline-jobs", videoId] as const,
  trash: () => ["trash"] as const,
  mediaUrl: {
    all: () => ["media-url"] as const,
    video: (videoId: string | undefined) => ["media-url", videoId] as const,
    /** 本机没有文件时的播放地址：网盘「在线看」导入的从网盘拉，否则从局域网里的电脑转发。 */
    lan: (videoId: string | undefined) => ["media-url", "lan", videoId] as const,
    /** 本机记着的文件还在不在（不在时改找网盘、局域网）。 */
    present: (videoId: string | undefined) => ["media-url", "present", videoId] as const,
  },

  // —— 单个视频的资料 ——
  /** AI 产物键。流水线完成事件按阶段名失效，所以产物名必须与阶段名一致。 */
  artifact: (kind: ArtifactKind, videoId: string) => [kind, videoId] as const,
  /** 这种产物、所有视频的（批量重写停下后整批失效）。 */
  artifacts: (kind: ArtifactKind) => [kind] as const,
  transcripts: (videoId: string) => ["transcripts", videoId] as const,
  slides: (videoId: string) => ["slides", videoId] as const,
  /** 导入的 PPT：挂在 slides 键下面，课件页一刷新（提取、认字会重新对页）它跟着刷。 */
  slideDeck: (videoId: string) => ["slides", videoId, "deck"] as const,
  /** 这一讲的代码：从课件里认的，课件页一变就重看有几处。 */
  lectureCode: (videoId: string) => ["slides", videoId, "code"] as const,
  /** 几段 Python 跑起来还差什么没下。 */
  codeMissing: (codes: string[]) => ["code-missing", codes] as const,
  /** 课件手写批注的全部笔画。不挂在 slides 下面：课件重截不改笔迹。 */
  slideInk: (videoId: string) => ["slide-ink", videoId] as const,
  /** 写过字的时刻（进度条记号）。 */
  slideInkMarks: (videoId: string) => ["slide-ink-marks", videoId] as const,
  /** 笔迹那一刻的原画面。 */
  slideInkFrame: (videoId: string, atMs: number) => ["slide-ink-frame", videoId, atMs] as const,
  slideImage: (videoId: string, imagePath: string) =>
    ["slide-image", videoId, imagePath] as const,
  /** 补齐课件图这件事（`missing` 是还缺几页）；不挂在 slides 下面，补好了刷新课件页时不会又跑一遍。 */
  slideImages: (videoId: string, missing: number) => ["slide-images", videoId, missing] as const,
  screenshots: (videoId: string) => ["screenshots", videoId] as const,
  clips: (videoId: string) => ["clips", videoId] as const,
  comments: (videoId: string) => ["videoComments", videoId] as const,
  danmaku: (videoId: string) => ["danmaku", videoId] as const,
  subscriptions: (courseId: string) => ["subscriptions", courseId] as const,
  translations: (videoId: string, lang: string) => ["translations", videoId, lang] as const,
  /** 一个视频的全部译文（各语言）：按前缀整组失效用。 */
  translationsOfVideo: (videoId: string) => ["translations", videoId] as const,
  noteVersions: (videoId: string) => ["note-versions", videoId] as const,
  remoteMediaSize: (videoId: string) => ["remote-media-size", videoId] as const,
  /** 暂停即板书：按 30 秒一格缓存。 */
  boardNote: (videoId: string, bucket: number) => ["board-note", videoId, bucket] as const,
  boardDiscussion: (videoId: string, bucket: number) => ["board-discussion", videoId, bucket] as const,
  quizCourseRules: (videoId: string) => ["quiz-course-rules", videoId] as const,
  manualImportPreview: (kind: "quiz" | "cards", videoId: string, text: string) =>
    ["manual-import-preview", kind, videoId, text] as const,
  /** 翻译术语表按课程 + 语言一份；这里按视频取，后端换成它所在的课程。 */
  glossary: (videoId: string, lang: string) => ["glossary", videoId, lang] as const,
  videoCover: (videoId: string) => ["video-cover", videoId] as const,
  videoCrop: (videoId: string) => ["video-crop", videoId] as const,
  silenceSkips: (videoId: string) => ["video-skips", videoId] as const,

  // —— 课程知识点 ——
  courseKnowledge: (courseId: string) => ["course-knowledge", courseId] as const,
  courseConcepts: (courseId: string) => ["course-concepts", courseId] as const,
  /** 笔记反链：哪些笔记链到了这一讲 / 这个知识点。 */
  noteBacklinks: (courseId: string, kind: "video" | "concept", targetId: string) =>
    ["note-backlinks", courseId, kind, targetId] as const,
  reviewBook: (courseId: string) => ["review-book", courseId] as const,
  /** 复习资料是不是还在后端生成（挂在 reviewBook 下面，跟着它一起失效）。 */
  reviewBookRunning: (courseId: string) => ["review-book", courseId, "running"] as const,
  /** 复习播客稿：按章节正文的生成时刻区分，章节重写后自然换一份。 */
  reviewPodcast: (courseId: string, chapterIdx: number, chapterAt: number | null) =>
    ["review-podcast", courseId, chapterIdx, chapterAt] as const,

  // —— 间隔复习 ——
  srs: {
    countDue: () => ["srs-count-due"] as const,
    nextDue: () => ["srs-next-due"] as const,
    dueByCourse: () => ["srs-due-by-course"] as const,
    cardMarks: (videoId: string) => ["srs-card-marks", videoId] as const,
    /** 卡片盒各格卡数（复习的卡片盒样式）。 */
    cardBox: () => ["srs-card-box"] as const,
    cardHistory: (cardId: string) => ["srs-card-history", cardId] as const,
    mistakes: (courseId: string | null) => ["srs-mistakes", courseId] as const,
    /** 所有课程的错题：按前缀整组失效用。 */
    mistakesAll: () => ["srs-mistakes"] as const,
    /** 错题变式：带会话序号和第几张，同一张卡再出现时重新问。 */
    variant: (cardId: string, sessionId: number, index: number) =>
      ["srs-mistake-variant", cardId, sessionId, index] as const,
    /** 错题本里要的变式：每次打开对话框现要一道。 */
    variantAsked: (cardId: string, session: number) => ["srs-mistake-variant-asked", cardId, session] as const,
    quizCalibration: (courseId: string | null) => ["srs-quiz-calibration", courseId] as const,
    quizCalibrationAll: () => ["srs-quiz-calibration"] as const,
    reviewForecast: (today: string) => ["review-forecast", today] as const,
    mockExamHistory: (courseIds: string[]) => ["srs-mock-exam-history", ...courseIds] as const,
    mockExamFresh: {
      all: () => ["srs-mock-exam-fresh"] as const,
      courses: (courseIds: string[]) => ["srs-mock-exam-fresh", ...courseIds] as const,
    },
    conceptMastery: {
      all: () => ["srs-concept-mastery"] as const,
      course: (courseId: string) => ["srs-concept-mastery", courseId] as const,
    },
    conceptDue: {
      all: () => ["srs-concept-due"] as const,
      course: (courseId: string) => ["srs-concept-due", courseId] as const,
    },
    /** 复习会话锁定的一副牌：带会话序号，重新打开必然重新查库。 */
    session: (sessionId: number) => ["srs-due-session", sessionId] as const,
    mistakeSession: (courseId: string | null, sessionId: number) =>
      ["srs-mistake-session", courseId, sessionId] as const,
    conceptSession: (courseId: string, conceptId: string, sessionId: number) =>
      ["srs-due-concept", courseId, conceptId, sessionId] as const,
  },
  weakConcepts: () => ["weak-concepts"] as const,

  // —— 费曼复述 ——
  feynman: {
    attempts: (topicKey: string) => ["feynman-attempts", topicKey] as const,
    examReady: (topicKey: string) => ["feynman-exam-ready", topicKey] as const,
    mastered: {
      all: () => ["feynman-mastered"] as const,
      course: (courseId: string, conceptKeys: readonly string[]) =>
        ["feynman-mastered", courseId, conceptKeys] as const,
    },
    masterySummary: () => ["feynman-mastery-summary"] as const,
  },

  // —— 导入 / 搜索 ——
  webdav: {
    sources: () => ["webdav-sources"] as const,
    browseSource: (sourceId: string) => ["webdav-browse", sourceId] as const,
    browse: (sourceId: string | null, path: string) => ["webdav-browse", sourceId, path] as const,
  },
  palette: {
    contentSearch: (query: string) => ["palette-content-search", query] as const,
    onlineSearch: (query: string) => ["palette-online-search", query] as const,
  },

  // —— 学习统计 ——
  stats: {
    continue: () => ["stats-continue"] as const,
    daily: (day: string) => ["stats-daily", day] as const,
    courses: () => ["stats-courses"] as const,
    courseVideoIds: () => ["stats-course-video-ids"] as const,
    videoProgress: () => ["stats-video-progress"] as const,
  },

  // —— 开发者控制台 ——
};
