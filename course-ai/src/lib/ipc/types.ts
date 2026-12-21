/** ipc 各领域共用的载荷与进度事件类型。 */
import type { QuizQuestion, Video } from "../types";

export interface WhisperModel {
  id: string;
  display_name: string;
  size_bytes: number;
  url: string;
  /** 这台设备放得下（手机上按可用内存判断）。旧后端没有这个字段，当作放得下。 */
  fits_memory?: boolean;
}

export interface ModelsDir {
  path: string;
  is_default: boolean;
  default_path: string;
  /** 这个目录里已下载的模型一共多大。 */
  size_bytes: number;
  /** 其中已经不再使用的旧模型（Whisper、桌面上的旧版 Qwen3-ASR）占多少。 */
  legacy_bytes: number;
}

export interface NativeCloudSyncStatus {
  accountStatus: string;
  started: boolean;
  pendingChanges: number;
  lastError?: string | null;
  nativeBridgeAvailable: boolean;
}

export interface CloudSyncProbeAccountChangeResult {
  changed: boolean;
  native: NativeCloudSyncStatus;
}

export interface CloudSyncStatus {
  deviceId: string;
  enabled: boolean;
  bootstrapComplete: boolean;
  pendingOutbox: number;
  incomingFiles: number;
  native: NativeCloudSyncStatus;
}

export interface CloudSyncProbeArmResult {
  sessionCode: string;
  sessionId: string;
  expiresAtMs: number;
  native: NativeCloudSyncStatus;
}

export interface CloudSyncProbeStatus {
  sessionId: string;
  requestId?: string | null;
  state:
    | "armed"
    | "expired"
    | "sending"
    | "waitingForReceipt"
    | "backgroundDeliveryNotObserved"
    | "waitingForReplay"
    | "waitingForReplayAck"
    | "waitingForReplayReceipt"
    | "duplicateApplicationDetected"
    | "complete";
  requestCloudAcked: boolean;
  receiptReceived: boolean;
  sameICloudAccount: boolean;
  firstDeliveryTrigger?: string | null;
  firstDeliveryAppState?: string | null;
  replayCount: number;
  replayBaselineDeliveries?: number | null;
  replayCloudAcked: boolean;
  observedDeliveries: number;
  appliedCount: number;
}

export interface CloudSyncProbeStopResult {
  status: CloudSyncProbeStatus;
  native: NativeCloudSyncStatus;
}

/** 设置里可改的 AI 任务提示词；`default_prompt` 是内置文案，删除覆盖后回到它。 */
export interface AiPromptTemplate {
  id: string;
  default_prompt: string;
}

/** 目录扫描出的可导入视频（批量导入用）。 */
export interface FolderVideo {
  path: string;
  name: string;
  /** B 站客户端的缓存目录：导入时先把音视频合成成一个 mp4。 */
  bilibili_cache?: boolean;
}

/** 批量导入的结果：导进来的视频，加上没导进来的文件和原因。 */
export interface BatchImport {
  videos: Video[];
  failed: ImportFailure[];
}

export interface ImportFailure {
  path: string;
  error: string;
}

/** 间隔重复：到期待复习卡片。 */
export interface DueCard {
  id: string;
  video_id: string | null;
  course_id: string | null;
  front: string;
  back: string;
  source_ms: number | null;
  question_type?: "single" | "multi" | "judge" | null;
  options?: string[] | null;
  correct_options?: string[] | null;
  /**
   * 四个评分档按下去各自会推到多久之后（毫秒，下标 0..3 对应 重来/困难/良好/容易）。
   * 由后端用与真正落库排期同一个函数算出，不在前端重算——按钮上写的必须是会发生的事。
   */
  preview_ms: number[];
}

/** 某概念的待复习卡片数（概念面板「复习 N」）。 */
export interface ConceptDue {
  concept_id: string;
  due: number;
}

/** 薄弱主题：某概念的复习表现（差评率越高越薄弱）。 */
export interface WeakConcept {
  concept_id: string;
  name: string;
  course_id: string;
  course_name: string;
  reviews: number;
  fails: number;
  again_rate: number;
}

/** 学习统计：按本地日聚合的观看毫秒与复习张数。 */
export interface DayTotal {
  day: string;
  watched_ms: number;
  /** 当天复习的卡片张数（只复习没看视频的一天也算学习了）。 */
  reviews: number;
  /** 其中评分「良好/容易」的张数。 */
  good_reviews: number;
}

/** 某视频的播放进度（毫秒）。完成度按 position/duration 判定。 */
export interface VideoProgress {
  video_id: string;
  position_ms: number;
  duration_ms: number | null;
  /** 所属课程。 */
  course_id: string;
  /** 最后写入时刻（毫秒；同步来的保留对端时刻）。 */
  updated_at: number;
}

/** 学习统计：每门课累计观看毫秒与最近学习时刻。 */
export interface CourseTotal {
  course_id: string;
  watched_ms: number;
  last_ts: number;
}

/** 「继续学习」条目：每门课上次看到的视频（供一键续播）。 */
export interface ContinueRow {
  course_id: string;
  course_name: string;
  video_id: string;
  video_title: string;
  last_ts: number;
}

/** 概念的一处出现（带视频标题，供点击跳转）。 */
/** 一篇链到某一讲 / 某个知识点的笔记（反链）。 */
export interface NoteBacklink {
  video_id: string;
  video_title: string;
  /** 第一处提到它的那一段。 */
  snippet: string;
  /** 这篇笔记里链了它几次。 */
  mentions: number;
  /** 那一段里第一个时间戳（毫秒）。 */
  ms: number | null;
}

export interface ConceptOccurrence {
  video_id: string;
  video_title: string;
  start_ms: number;
  end_ms?: number | null;
  excerpt?: string | null;
}

/** 课程里的一个概念及其出现位置。 */
export interface CourseConcept {
  id: string;
  name: string;
  summary?: string | null;
  /** 展开知识点时展示的一段 AI 解释（分析时依据字幕片段预生成）。 */
  explanation?: string | null;
  /** 合并进来的别名（同一个知识点的其他叫法，比如缩写、英文名）。 */
  aliases?: string[];
  occurrences: ConceptOccurrence[];
}

export interface CourseKnowledgeGroup {
  title: string;
  summary: string | null;
  concepts: CourseConcept[];
}

/** 课程知识分析进度：已处理视频数 / 总数 / 当前视频标题。 */
export interface AnalyzeProgress {
  done: number;
  total: number;
  title: string;
}

/**
 * 课件提取进度。`sample` 是降采样通读整段视频（耗时大头，total 为估算的采样帧数，
 * 拿不到时长时为 0），`capture` 是逐页截全分辨率图（total 为页数）。
 */
export interface SlidesProgress {
  phase: "sample" | "capture";
  done: number;
  total: number;
}

export type SlidesExtractEvent = { type: "progress" } & SlidesProgress;

/** 课件页 OCR 进度：已识别页数 / 待识别总数。 */
export interface SlidesOcrProgress {
  done: number;
  total: number;
}

export type SlidesOcrEvent = { type: "progress" } & SlidesOcrProgress;

/**
 * 网络视频下载过程中的事件（`url-import:<requestId>`）。
 * B 站的视频流、音频流分开下，progress 每一路各走一遍 0→100%。
 */
export type UrlImportEvent =
  | {
      type: "progress";
      downloaded: number;
      total: number | null;
      /** 字节/秒 */
      speed: number | null;
      /** 剩余秒数 */
      eta: number | null;
    }
  | { type: "merging" }
  /** 视频流中途断开，正在降到这一档清晰度重下。 */
  | { type: "retrying"; maxHeight: number }
  /** 视频下完了，正在单独下字幕。 */
  | { type: "subtitles" }
  /** 字幕被限流（HTTP 429），等这么多秒再试。 */
  | { type: "subtitlesWaiting"; seconds: number }
  /** 没拿到字幕（没有这一语言的轨、一直被限流或别的原因没下成）：导入后改用语音识别。 */
  | { type: "subtitlesSkipped"; rateLimited: boolean; failed: boolean };

/** 下载任务里字幕那一步的状态（视频下完后单独下，拿不到不算失败）。 */
export type DownloadSubtitleState = "fetching" | "waiting" | "skipped" | "rateLimited" | "failed";

/** 后台下载队列里的一个任务（`download:update` 事件与 `cmd_list_downloads` 共用）。 */
export type DownloadStatus =
  | "queued"
  | "downloading"
  | "merging"
  /** 已下完，正在挪进课程目录、写库；这一段不能取消。 */
  | "importing"
  | "done"
  | "failed"
  | "canceled";

export interface DownloadJob {
  id: string;
  batchId: string;
  courseId: string;
  url: string;
  title: string;
  status: DownloadStatus;
  downloaded: number;
  total: number | null;
  /** 字节/秒 */
  speed: number | null;
  /** 剩余秒数 */
  eta: number | null;
  /** 视频流中途断开、正在降到这一档清晰度重下；正常进度时为 null。 */
  retryHeight: number | null;
  /** 字幕这一步；没请求字幕或还没到这一步时为 null。 */
  subtitle: DownloadSubtitleState | null;
  /** subtitle 为 waiting 时还要等几秒。 */
  subtitleWait: number | null;
  error: string | null;
  videoId: string | null;
  /** 第几次尝试；断流降档重下时 +1，进度条据此归零重来。 */
  attempt: number;
}

/** 小鹅通等防盗链站点：用户从浏览器复制的请求头。 */
export interface RequestHeaders {
  cookie?: string;
  referer?: string;
}

export interface ImportStages {
  slides: boolean;
  slidesOcr: boolean;
  chapters: boolean;
}

/** 入队一个下载。 */
export interface DownloadRequest {
  importStages?: ImportStages;
  url: string;
  title?: string;
  maxHeight?: number;
  subLang?: string;
  /** 字幕 AI 纠错偏好；undefined = 跟随全局设置 */
  subtitleAutocorrect?: boolean;
  /** 小鹅通等需要防盗链的站点：Cookie / Referer。 */
  headers?: RequestHeaders;
  /** 小鹅通 HLS：key 可能与 userId 逐字节 XOR。 */
  userId?: string;
  /** 这一集下完后自动跑流水线（批量导入为 true） */
  autoProcess?: boolean;
}

/** 一批下载全部结束（`download:batch-done`）。 */
export type DownloadBatchDoneEvent = { courseId: string };

/** 网络视频下载过程中的事件（`download:update`）。 */
export type DownloadJobEvent = DownloadJob;

/**
 * 一次批量识别的结果。
 *
 * 原来这里只有一个「认出几页」的数字，部分失败根本传不出来：只要有一页成功，
 * 界面就弹绿色的成功提示——哪怕后面几十页全因为额度耗尽失败了。
 */
export interface SlidesOcrOutcome {
  recognized: number;
  failed: number;
  total: number;
  attempted: number;
  stoppedEarly: boolean;
  canceled: boolean;
  error: string | null;
  /** 其中几页像有公式（或本地认成了乱码），交给能看图的大模型重认成了带 LaTeX 的字。 */
  formulas: number;
}

/** 设置里「公式页交给大模型重认」：开没开、「笔记」那一档用哪个模型、它能不能看图。 */
export interface SlideFormulaStatus {
  enabled: boolean;
  model: string | null;
  vision: boolean;
}

/** 这一讲导入的 PPT 现在的情况：一共几页、对上了几页课件、还有几页课件没认字所以对不上。 */
export interface SlideDeckStatus {
  fileName: string;
  pages: number;
  matchedPages: number;
  matchedSlides: number;
  slidesWaitingOcr: number;
  totalSlides: number;
}

/** 分析命令通过 `concept-analyze:<requestId>` 事件推送的进度 / 完成 / 出错。 */
export type AnalyzeEvent =
  | ({ type: "progress" } & AnalyzeProgress)
  | { type: "done"; count: number }
  | { type: "error"; message: string };

/** 首页课程知识页：总览、主题分组及可回看的真实字幕来源。 */
export interface CourseKnowledge {
  overview: string | null;
  groups: CourseKnowledgeGroup[];
  generated_at: number | null;
  covered_videos: number;
  total_videos: number;
  stale: boolean;
  /** 先修关系和建议的学习顺序；老后端没有这一项。 */
  route?: ConceptRoute;
}

/** 一门课的先修关系：[知识点 id, 它的前置 id]，和按先修排好的学习顺序。 */
export interface ConceptRoute {
  /** 什么时候排的；没排过是 null。 */
  ranked_at: number | null;
  edges: [string, string][];
  order: string[];
}

/** 复习资料正文里一条出处编号指向的视频与时间。 */
export interface ReviewSource {
  video_id: string;
  video_title: string;
  start_ms: number | null;
}

/** 复习资料的一章。content_md 为 null：还没写成（看 error）。 */
export interface ReviewChapter {
  idx: number;
  title: string;
  intro: string;
  content_md: string | null;
  sources: Record<string, ReviewSource>;
  error: string | null;
  /** 写这版正文之后，这章用到的笔记有了变化。 */
  stale: boolean;
  generated_at: number | null;
}

/** 复习播客的一句：主讲或一起复习的同学；text 里可能带出处标记，say 是念的版本。 */
export interface PodcastLine {
  speaker: "host" | "guest";
  text: string;
  say: string;
}

/** 复习资料某一章的两人对谈稿（系统语音念），按那一章正文缓存在本机。 */
export interface ReviewPodcast {
  chapter_idx: number;
  lines: PodcastLine[];
  generated_at: number;
}

/** 课程复习资料。还没生成过时 chapters 为空。 */
export interface ReviewBook {
  title: string | null;
  generated_at: number | null;
  chapters: ReviewChapter[];
  appendix: ReviewAppendix | null;
  appendix_stale: boolean;
  appendix_generated_at: number | null;
  appendix_error: string | null;
  /** 笔记小节有增减（加了视频等）：要重排目录才能把新内容放进来。 */
  outline_stale: boolean;
  videos_with_notes: number;
  videos_without_notes: string[];
}

export interface ReviewRound { name: string; goal: string; duration: string }
export interface ReviewFormula { name: string; latex: string; scene: string; chapter: string }
export interface ReviewGlossary { term: string; definition: string; chapter: string }
export interface ReviewFlashCard { front: string; back: string; chapter: string }
export interface ReviewAppendix {
  overview: string;
  usage_guide: ReviewRound[];
  formula_sheet: ReviewFormula[];
  glossary: ReviewGlossary[];
  flash_cards: ReviewFlashCard[];
}
export type ReviewProgress =
  | { stage: "outline" }
  | { stage: "chapters"; done: number; total: number }
  | { stage: "appendix" };

export interface ReviewOutcome {
  written: number;
  failed: number;
  canceled: boolean;
}

export type ReviewEvent =
  | { type: "progress"; progress: ReviewProgress }
  | { type: "done"; outcome: ReviewOutcome }
  | { type: "error"; message: string };

/** 一句字幕的译文（按分句序号对齐讲稿）。 */
export interface TranslationRow {
  segment_idx: number;
  text: string;
}

/** 字幕翻译进度：已翻 / 待翻句数。 */
/**
 * 从画面读字幕的进度：找字幕位置（截了几帧）→ 扫描画面（读了几帧）→ 认字（认了几句）
 * → AI 纠正形近字（百分比）。
 */
/** 按意思重新断句的结果：skipped / unchanged 都是没改。 */
export type ResegmentOutcome =
  | { kind: "skipped" }
  | { kind: "unchanged" }
  | { kind: "applied"; before: number; after: number };

export interface HardSubProgress {
  phase: "locate" | "scan" | "read" | "correct";
  done: number;
  total: number;
}

export interface TranslateProgress {
  /** glossary：从讲稿里挑术语；translate：逐批翻译；polish：检查后改有问题的句子。 */
  phase: "glossary" | "translate" | "polish";
  done: number;
  total: number;
}

export interface TranslateOutcome {
  /** 本次新翻的句数。 */
  translated: number;
  /** 检查后改过的句数。 */
  polished: number;
  /** 术语表新加了几条。 */
  termsAdded: number;
}

/** 翻译术语表里的一条：原文 → 译法。origin 记是 AI 挑的还是用户写的（用户写的优先）。 */
export interface GlossaryTerm {
  source: string;
  target: string;
  origin: "ai" | "user";
}

/** 一门课翻成某种语言时用的术语表。 */
export interface TranslationGlossary {
  courseId: string;
  lang: string;
  terms: GlossaryTerm[];
}

/** 订阅：跟踪一个合集 / 播放列表 / UP 主投稿页，有新视频时自动导入到课程。 */
export interface Subscription {
  id: string;
  course_id: string;
  url: string;
  title: string;
  auto_process: boolean;
  last_checked_at: number | null;
  last_error: string | null;
  created_at: number;
}

/** 笔记的一个历史版本（cmd_list_note_versions）。 */
export interface SavedNoteImage {
  id: string;
  /** 笔记里引用这张图用的 src（`note-image:<id>`）。 */
  src: string;
}

export interface NoteVersion {
  /** `h:<id>` 本机留底；`b:<文件名>` 每日启动快照。 */
  id: string;
  source: "history" | "backup";
  /** 这份内容最后被写入的时间（毫秒）。 */
  edited_at: number | null;
  /** 留底 / 快照的时间（毫秒）。 */
  captured_at: number;
  /** 与 getNotes 同形：Tiptap JSON 字符串或 markdown。 */
  content: string;
}

/** 一次版本检查的结果（GitHub 上最新的正式版）。 */
export interface UpdateCheck {
  /** 正在运行的版本。 */
  current: string;
  /** 最新的正式版，不带开头的 v。 */
  latest: string;
  /** 最新版比正在运行的新。 */
  newer: boolean;
  /** 发布页地址：更新说明和各平台的安装包。 */
  url: string;
}

/** 课件 OCR 的 PaddleOCR 模型（只在桌面上有）。 */
export type PaddleOcrStatus = {
  available: boolean;
  installed: boolean;
  downloadSize: number;
  sizeOnDisk: number;
};

/** 一组大模型用量（按用途 / 模型 / 课程分组，或某个视频的合计）。花费是按参考价估算的 USD。 */
export type AiUsageRow = {
  key: string;
  name: string | null;
  calls: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  costUsd: number;
  /** 查不到价格、没算进花费的调用次数。 */
  unpricedCalls: number;
};

export type AiUsageSummary = {
  sinceMs: number;
  total: AiUsageRow;
  byLabel: AiUsageRow[];
  byModel: AiUsageRow[];
  byCourse: AiUsageRow[];
  monthCostUsd: number;
  budgetUsd: number | null;
};

/** 能查余额的服务商（只认官方入口）。 */
export type BalanceVendor = "deepseek" | "moonshot" | "siliconflow" | "openrouter" | "workbuddy";

/** 一家服务商一个账号的余额（`cmd_provider_balances`）。金额照接口给的写成字符串，不换算。 */
export type ProviderBalance = {
  vendor: BalanceVendor;
  /** 查的是哪个模型配置的 Key（同一家配了几个账号时好分辨）。 */
  profileName: string;
  /** 余额够不够继续调用。 */
  isAvailable: boolean;
  /** total 是现在还能用的；granted / toppedUp 是其中赠送 / 充值的部分（有的接口不分）。 */
  balances: { currency: string; total: string; granted: string | null; toppedUp: string | null }[];
  /** 这一家没查成的原因；一家查失败不挡别家。 */
  error: string | null;
};

/** ChatGPT 登录方式：沿用这台设备的注册 / 换个账号 / 重新问「允许用套餐」。 */
export type ChatGptLoginMode = "default" | "new_account" | "consent";

/** ChatGPT 登录：浏览器里打开的授权页，和拿来等结果的编号。 */
export type ChatGptLoginStart = { id: string; url: string };

/** 登录的 ChatGPT 账号（不带令牌）。 */
export type ChatGptAccount = {
  email: string | null;
  /** ID 令牌里的套餐名（plus、pro…）。 */
  planType: string | null;
  /** 用户允许了 CoursePilot 用套餐额度。 */
  planGranted: boolean;
  /** 登录失效了：要重新登录。 */
  expired: boolean;
};

export type ChatGptOverview = {
  account: ChatGptAccount | null;
  /** 导入后自动生成这类后台任务也用套餐（默认关）。 */
  background: boolean;
};

/** 退出时 OpenAI 那边确认收回了授权没有。 */
export type ChatGptLogoutResult = { revoked: boolean };

/** 在浏览器里登录（Hugging Face、OpenRouter）：打开的授权页，和拿来等结果的编号。 */
export type BrowserLoginStart = { id: string; url: string };

/** 登录的 Hugging Face 账号（不带令牌）。 */
export type HuggingFaceAccount = {
  username: string;
  name: string | null;
  /** PRO 账号每月有一笔推理额度。 */
  isPro: boolean;
  /** 账号能付款（绑了卡或有余额）。 */
  canPay: boolean;
  /** 授权里有「调用推理服务」。 */
  inferenceGranted: boolean;
  /** 登录失效了：要重新登录。 */
  expired: boolean;
};

/** OpenRouter 登录拿到的 Key：前端填进这份配置再保存。 */
export type OpenRouterLoginKey = { key: string };

/** WorkBuddy 登录：在浏览器里打开的确认页，和拿来等结果的 state。 */
export type WorkBuddyLoginStart = { state: string; url: string };

/** 登录的 WorkBuddy 账号（不带令牌）。 */
export type WorkBuddyAccount = {
  nickname: string | null;
  /** uid 前 8 位，好认出是哪个号。 */
  uidHint: string;
  /** 登录多久后要重新登录（Unix 秒）；0 = 不知道。 */
  refreshExpiresAt: number;
};

/** 剩余积分（只算还在生效的包）。 */
export type WorkBuddyCredits = {
  remain: number;
  total: number;
  used: number;
  /** 还有余额的包里最早到期那天（北京时间 ISO）。 */
  expiresAt: string | null;
};

/** 每日签到活动今天的状态。 */
export type WorkBuddyCheckin = {
  active: boolean;
  checkedInToday: boolean;
  streakDays: number;
  dailyCredit: number;
  endsAt: string | null;
};

export type WorkBuddyCheckinResult = {
  claimed: boolean;
  credit: number;
  status: WorkBuddyCheckin | null;
};

/** 设置页 WorkBuddy 那张卡：账号、积分、签到，各自失败各写各的；没登录时都是 null。 */
export type WorkBuddyOverview = {
  account: WorkBuddyAccount | null;
  credits: WorkBuddyCredits | null;
  creditsError: string | null;
  checkin: WorkBuddyCheckin | null;
  checkinError: string | null;
};

/** 登录的 Qoder 账号（不带 PAT）。 */
export type QoderAccount = {
  name: string | null;
  /** uid 前 8 位，好认出是哪个号。 */
  uidHint: string;
  /** cn / global */
  region: string;
  userType: string;
};

/** 导入的 Trae 账号（不带令牌）。 */
export type TraeAccount = {
  name: string | null;
  /** uid 前 8 位。 */
  uidHint: string;
  /** cn / solo / intl / solo-intl */
  variant: string;
  /** 访问令牌到期（Unix 秒）；0 = 不知道。 */
  expiresAt: number;
  /** 有刷新令牌，过期前会自动续期。 */
  canRefresh: boolean;
  /** 凭据来自本机桌面客户端。 */
  desktop: boolean;
};

/** 设置 → 语义检索：一个本地嵌入模型。 */
export type SemanticLocalModel = {
  id: string;
  name: string;
  description: string;
  size: number;
  installed: boolean;
  sizeOnDisk: number;
};

/** 后台建语义索引的进度（`semantic-index:progress` 事件也是这个形状）。 */
export type SemanticIndexProgress = {
  running: boolean;
  pending: number;
  done: number;
  currentTitle: string | null;
  lastError: string | null;
};

export type SemanticBackend = "off" | "local" | "cloud";

export type SemanticStatus = {
  backend: SemanticBackend;
  localSupported: boolean;
  localModel: string | null;
  cloudProfile: string | null;
  cloudModel: string | null;
  models: SemanticLocalModel[];
  /** 设置齐全、真能算向量。 */
  active: boolean;
  indexed: number;
  total: number;
  progress: SemanticIndexProgress;
  /** 重排用的配置和模型名；没设置为 null。 */
  rerankProfile: string | null;
  rerankModel: string | null;
};

/** 本机小模型测一次速的结果（`cmd_local_llm_speed_test`，存在本机）。 */
export type LocalLlmSpeed = {
  modelId: string;
  /** 每秒写多少 token。 */
  tokensPerSecond: number;
  /** 每秒读多少 token。 */
  promptTokensPerSecond: number;
  /** 起服务、读模型花了多久（毫秒）；已经在跑是 0。 */
  loadMs: number;
  /** 「GPU：Apple M2」或「CPU」。 */
  device: string;
  measuredAt: number;
};

/** 本机小模型的一档（轻 / 标准）。 */
export type LocalLlmModel = {
  /** 存进配置 `model` 的 id，如 `local:qwen3.5-2b`。 */
  id: string;
  tier: "light" | "standard";
  name: string;
  fileName: string;
  size: number;
  installed: boolean;
  sizeOnDisk: number;
  recommendedRamGb: number;
  /** 这一档接得住的任务：chapters / summary / mindmap。 */
  tasks: string[];
  speed: LocalLlmSpeed | null;
};

export type LocalLlmStatus = {
  /** 只有电脑上能跑。 */
  supported: boolean;
  /** 本机内存（字节）；读不到为 null。 */
  totalMemory: number | null;
  /** 按内存推荐的一档；内存太小为 null。 */
  recommendedTier: "light" | "standard" | null;
  /** 每秒写不到这么多 token 就算慢。 */
  slowTokensPerSecond: number;
  models: LocalLlmModel[];
};

export type SemanticTest = { dimensions: number; millis: number };

export type RerankTest = { millis: number; rankedCorrectly: boolean };

/** 设置 → 多设备同步：网盘上看到的另一台设备。 */
export type RemoteSyncDevice = {
  deviceId: string;
  name: string | null;
  platform: string | null;
  seenAt: number;
};

export type RemoteSyncReport = {
  pushed: number;
  pulled: number;
  applied: number;
  parked: number;
  pending: number;
};

export type RemoteSyncRunState = {
  running: boolean;
  lastSuccessAt: number | null;
  lastError: string | null;
  lastReport: RemoteSyncReport | null;
};

export type RemoteSyncStatus = {
  enabled: boolean;
  url: string;
  folder: string;
  user: string;
  hasPassword: boolean;
  deviceId: string;
  deviceName: string;
  pending: number;
  devices: RemoteSyncDevice[];
  state: RemoteSyncRunState;
  uploadMedia: boolean;
  media: RemoteSyncMediaState;
};

/** 网盘同步的端到端加密（`sync/e2ee.rs` 的 `E2eeStatus`）。 */
export type RemoteSyncE2eeStatus = {
  /** 网盘上开没开；unknown = 连不上网盘。 */
  remote: "off" | "on" | "unknown";
  /** 这台设备有对得上的密钥。 */
  unlocked: boolean;
  /** 本机有密钥，但和网盘上的不是同一把。 */
  mismatch: boolean;
  /** 这台设备在网盘上的旧明文都重写成密文了。 */
  sealed: boolean;
  error: string | null;
};

/** 视频上传进度（`remote-sync:media` 事件也是这个形状）。 */
export type RemoteSyncMediaState = {
  uploading: { videoId: string; title: string; sent: number; total: number } | null;
  lastError: string | null;
};

/** 从网盘（WebDAV）导入：一个网盘来源。 */
export type WebDavSource = {
  id: string;
  /** `webdav`，或 `quark`（夸克网盘，用网页版 Cookie）。 */
  kind: "webdav" | "quark";
  name: string;
  url: string;
  user: string;
  hasPassword: boolean;
  /** 同步用的网盘账号（在「多设备同步」里改，这里不能改、删）。 */
  isSync: boolean;
};

/** 网盘里的一项。 */
export type WebDavEntry = {
  name: string;
  /** 相对来源根目录的路径（文件夹以 / 结尾）。 */
  path: string;
  isDir: boolean;
  size: number | null;
  isVideo: boolean;
  /** 文件的完整地址（文件夹为空）。 */
  url: string;
};

/** 在线看的视频「下载到本机」的进度（`webdav-import:download` 事件）。 */
export type WebDavDownloadEvent = {
  videoId: string;
  downloaded: number;
  total: number | null;
  done: boolean;
};

/** 局域网直连播放（只有电脑上能开）。 */
export type LanShareStatus = {
  supported: boolean;
  enabled: boolean;
  running: boolean;
  port: number | null;
  /** 这台电脑在局域网里的地址（开着时才有）。 */
  addresses: string[];
  error: string | null;
};

/** 从网盘下载视频的进度（`remote-sync:download` 事件）。 */
export type RemoteSyncDownloadEvent = {
  videoId: string;
  received: number;
  total: number;
  done: boolean;
  error: string | null;
};

/** 局域网整段下载的进度（`lan-share:download` 事件）。 */
export type LanDownloadEvent = {
  videoId: string;
  downloaded: number;
  total: number;
  done: boolean;
  error: string | null;
};

/** 进度条上的一个标记：这一讲里做成复习卡的时刻；lapses>0 表示答错过。 */
export interface CardMark {
  card_id: string;
  source_ms: number;
  lapses: number;
}

/** 一次复习：时间、评分（1..4）与复习后的稳定度（天）。 */
export interface ReviewPoint {
  ts: number;
  rating: number;
  stability: number;
}

/** 记忆曲线：R(t) = (1 + factor·t/S)^decay，t、S 以天计。 */
export interface CardHistory {
  card_id: string;
  front: string;
  created_at: number;
  reviews: ReviewPoint[];
  due_at: number | null;
  factor: number;
  decay: number;
}

/** 复习排期的记忆参数（FSRS-6）。 */
export interface SrsParamsInfo {
  /** 用的是按自己的复习记录训练出来的参数。 */
  trained: boolean;
  trainedAt: number | null;
  reviewCount: number;
  cardCount: number;
  /** 训练后 / 训练前的预测误差（0..1）。 */
  rmse: number | null;
  previousRmse: number | null;
  /** 现在攒了多少条可训练的记录、至少要多少条。 */
  availableItems: number;
  minItems: number;
}

export type SrsOptimizeOutcome =
  | { kind: "notEnough"; availableItems: number; minItems: number }
  | { kind: "alreadyOptimal"; rmse: number }
  | { kind: "updated"; rmse: number; previousRmse: number; reviewCount: number; cardCount: number };

/** 错题本里的一张卡：答错过、还没连对三次。 */
export interface MistakeCard {
  card_id: string;
  video_id: string | null;
  course_id: string | null;
  front: string;
  back: string;
  source_ms: number | null;
  lapses: number;
  streak: number;
}

/**
 * 一个知识点的掌握情况和依据（收集册、知识点的「掌握依据」）：卡数、复习过的卡数、
 * 复习过的卡现在平均还记得多少（0..1）、最近一次复习、还没赢回来的错题、最近一次费曼复述。
 */
export interface ConceptMastery {
  concept_id: string;
  cards: number;
  reviewed: number;
  retention: number | null;
  last_reviewed: number | null;
  open_mistakes: number;
  feynman: FeynmanEvidence | null;
  /** 练习里标了「猜的」却答对了的题（按题去重）。 */
  guessed_right: number;
  /** 练习里标了「有把握」却没答对的题（按题去重）。 */
  sure_wrong: number;
}

/** 模拟考卷子上的一道题：题目原样（前端清洗后渲染），带出处和归到的知识点。 */
export interface MockExamQuestion {
  video_id: string;
  video_title: string;
  concept_id: string | null;
  concept_name: string | null;
  question: unknown;
  /** 建议用时。 */
  time_ms: number;
}

export interface MockExamPaper {
  course_id: string;
  /** 这门课一共有几道能进卷子的题。 */
  available: number;
  questions: MockExamQuestion[];
  time_limit_ms: number;
}

/** 交卷时一道题的结果；blank 是没答。 */
export interface MockExamAnswer {
  video_id: string;
  stem: string;
  type: string;
  outcome: "correct" | "partial" | "wrong" | "blank";
  elapsed_ms: number;
  concept_id: string | null;
}

export interface MockExamSummary {
  id: string;
  name: string | null;
  started_at: number;
  finished_at: number;
  time_limit_ms: number;
  total: number;
  correct: number;
  partial: number;
  wrong: number;
  blank: number;
  /** 百分制：答对算一题，对一部分算半题。 */
  score: number;
}

export interface MockExamResult {
  summary: MockExamSummary;
  /** 这次收进错题本的题数。 */
  filed: number;
  /** 上一次的分数；第一次考是 null。 */
  previous_score: number | null;
}

/** 答练习题之前标的把握。 */
export type QuizConfidence = "sure" | "unsure" | "guess";

/** 记下一次作答之后：这道题有没有收进错题本。 */
export interface QuizAnswerRecorded {
  mistake: boolean;
}

/** 一档把握下答过几题、答对几题、对一部分几题。 */
export interface CalibrationRow {
  confidence: QuizConfidence;
  answered: number;
  correct: number;
  partial: number;
}

/** 最近一次费曼复述：讲到几个要点（共几个）、讲错几处、算不算讲清了、什么时候。 */
export interface FeynmanEvidence {
  covered: number;
  total: number;
  wrong: number;
  clear: boolean;
  at: number;
}

/** 暂停即板书：两到四行板书、每行老师会怎么念（公式念成话），以及读了哪一段字幕。 */
export interface BoardNote {
  lines: string[];
  /** 和 lines 一一对应；老后端没有这一项。 */
  speech?: string[];
  start_ms: number;
  end_ms: number;
}

/** 课堂讨论里谁在说：老师、同学甲（提问）、同学乙（说出常见的想错处）。 */
export type BoardSpeaker = "teacher" | "asker" | "doubter";

/** 暂停时「听同学讨论」：四到六句，最后是老师的小结。 */
export interface BoardDiscussion {
  turns: { speaker: BoardSpeaker; text: string; say: string }[];
  start_ms: number;
  end_ms: number;
}

/** 首次使用向导的花费估算：一小时课的 token 与每个候选模型的花费。 */
export interface LectureEstimate {
  tokens: {
    promptTokens: number;
    cachedTokens: number;
    completionTokens: number;
    /** true：按自己最近处理过的课算；false：粗估。 */
    fromHistory: boolean;
    videos: number;
  };
  /** 与请求的模型一一对应；查不到价格为 null。 */
  costPerHourUsd: (number | null)[];
}

/** 超星 / 学习通里的一门课。 */
export type ChaoxingCourse = {
  courseId: string;
  clazzId: string;
  cpi: string;
  title: string;
  teacher: string;
};

/** 超星课程里的一个视频；`url` 直接交给下载队列。 */
export type ChaoxingVideo = {
  url: string;
  objectId: string;
  title: string;
  /** 所在章的名字；拿不到时为空。 */
  chapter: string;
};

/** 本机 MCP 接口的状态。令牌只在接口开着时给出。 */
export interface McpStatus {
  supported: boolean;
  enabled: boolean;
  running: boolean;
  url: string | null;
  token: string | null;
  tools: string[];
  error: string | null;
}

/** 手动导入里没导进去的一题 / 一张：第几行开始（JSON 导入时为 0，题号写在 message 里），为什么。 */
export interface ImportProblem {
  line: number;
  message: string;
}

export interface QuizImportPreview {
  questions: QuizQuestion[];
  problems: ImportProblem[];
}

export interface CardImportPreview {
  cards: { front: string; back: string }[];
  problems: ImportProblem[];
}

export interface ManualImportResult {
  added: number;
  /** 复习卡：这一讲里已经有同一正面的，跳过。 */
  skipped: number;
  problems: ImportProblem[];
}

/** 设置 → 网络：代理。跟随系统 / 不用代理 / 自定义。 */
export type ProxyMode = "system" | "direct" | "custom";

export type ProxySettings = {
  mode: ProxyMode;
  /** 自定义代理地址（不带密码），如 http://127.0.0.1:7890。 */
  url: string;
  /** 自定义代理时国内站点直连。 */
  domesticDirect: boolean;
  /** 另外不走代理的地址，逗号或换行隔开。 */
  bypass: string;
};

export type ProxyView = {
  settings: ProxySettings;
  /** 钥匙串里存着代理密码（不回读）。 */
  hasPassword: boolean;
  /** 「国内站点直连」包括的域名。 */
  domestic: string[];
};

export type ProxyProbe = {
  target: "overseas" | "bilibili" | "llm";
  /** 大模型配置的名字（其它目标为空）。 */
  name: string;
  host: string;
  /** 按设置直连，不走代理。 */
  direct: boolean;
  ok: boolean;
  ms: number | null;
  status: number | null;
  failure: "timeout" | "proxy" | "connect" | "tls" | "other" | null;
  detail: string | null;
};

/** 一张 B 站登录二维码。`svg` 是后端画好的二维码图片；登录凭证只留在后端。 */
export type BilibiliQrTicket = {
  qrcodeKey: string;
  svg: string;
  expiresInSecs: number;
};

/** 扫码状态：没扫 / 扫了等手机确认 / 二维码失效 / 已登录（凭证已存好）。 */
export type BilibiliQrState = "waiting" | "scanned" | "expired" | "loggedIn";
