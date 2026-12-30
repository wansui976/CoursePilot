/** ipc 各领域共用的载荷与进度事件类型。 */
// 下面这些类型由 Rust 结构体生成（ts-rs，见 src-tauri/Cargo.toml），不要在这里手写。
import type { AiPromptTemplate } from "./bindings/AiPromptTemplate";
import type { AnalyzeEvent } from "./bindings/AnalyzeEvent";
import type { AnalyzeProgress } from "./bindings/AnalyzeProgress";
import type { BalanceVendor } from "./bindings/BalanceVendor";
import type { BatchImport } from "./bindings/BatchImport";
import type { BilibiliQrState } from "./bindings/BilibiliQrState";
import type { BilibiliQrTicket } from "./bindings/BilibiliQrTicket";
import type { BoardDiscussion } from "./bindings/BoardDiscussion";
import type { BoardNote } from "./bindings/BoardNote";
import type { CalibrationRow } from "./bindings/CalibrationRow";
import type { CardHistory } from "./bindings/CardHistory";
import type { CardImportPreview } from "./bindings/CardImportPreview";
import type { CardMark } from "./bindings/CardMark";
import type { ChaoxingCourse } from "./bindings/ChaoxingCourse";
import type { ChaoxingVideo } from "./bindings/ChaoxingVideo";
import type { ConceptDue } from "./bindings/ConceptDue";
import type { ConceptMastery } from "./bindings/ConceptMastery";
import type { ConceptOccurrence } from "./bindings/ConceptOccurrence";
import type { ConceptRoute } from "./bindings/ConceptRoute";
import type { ContinueRow } from "./bindings/ContinueRow";
import type { CourseConcept } from "./bindings/CourseConcept";
import type { CourseKnowledge } from "./bindings/CourseKnowledge";
import type { CourseKnowledgeGroup } from "./bindings/CourseKnowledgeGroup";
import type { CourseTotal } from "./bindings/CourseTotal";
import type { DayTotal } from "./bindings/DayTotal";
import type { DownloadJob } from "./bindings/DownloadJob";
import type { DownloadRequest } from "./bindings/DownloadRequest";
import type { DownloadStatus } from "./bindings/DownloadStatus";
import type { DownloadSubtitleState } from "./bindings/DownloadSubtitleState";
import type { DueCard } from "./bindings/DueCard";
import type { FeynmanEvidence } from "./bindings/FeynmanEvidence";
import type { FolderVideo } from "./bindings/FolderVideo";
import type { GlossaryTerm } from "./bindings/GlossaryTerm";
import type { HardSubProgress } from "./bindings/HardSubProgress";
import type { ImportFailure } from "./bindings/ImportFailure";
import type { ImportProblem } from "./bindings/ImportProblem";
import type { ImportStages } from "./bindings/ImportStages";
import type { LectureEstimate } from "./bindings/LectureEstimate";
import type { MistakeCard } from "./bindings/MistakeCard";
import type { MistakeVariant } from "./bindings/MistakeVariant";
import type { VariantAnswered } from "./bindings/VariantAnswered";
import type { OnlineLectureResult } from "./bindings/OnlineLectureResult";
import type { OfflineCopy } from "./bindings/OfflineCopy";
import type { OfflineProgress } from "./bindings/OfflineProgress";
import type { OnlineStream } from "./bindings/OnlineStream";
import type { StreamTrack } from "./bindings/StreamTrack";
import type { MockExamPaper } from "./bindings/MockExamPaper";
import type { MockExamResult } from "./bindings/MockExamResult";
import type { MockExamSummary } from "./bindings/MockExamSummary";
import type { SyllabusBrief } from "./bindings/SyllabusBrief";
import type { SyllabusConcept } from "./bindings/SyllabusConcept";
import type { SyllabusCourse } from "./bindings/SyllabusCourse";
import type { SyllabusEntry } from "./bindings/SyllabusEntry";
import type { SyllabusHit } from "./bindings/SyllabusHit";
import type { SyllabusItem } from "./bindings/SyllabusItem";
import type { SyllabusLevel } from "./bindings/SyllabusLevel";
import type { SyllabusPreview } from "./bindings/SyllabusPreview";
import type { SyllabusState } from "./bindings/SyllabusState";
import type { InkAnchor } from "./bindings/InkAnchor";
import type { InkColor } from "./bindings/InkColor";
import type { InkStroke } from "./bindings/InkStroke";
import type { HandoutInk } from "./bindings/HandoutInk";
import type { SlideInkChange } from "./bindings/SlideInkChange";
import type { SlideInkPage } from "./bindings/SlideInkPage";
import type { SlideImages } from "./bindings/SlideImages";
import type { SlideImagesProgress } from "./bindings/SlideImagesProgress";
import type { SyllabusView } from "./bindings/SyllabusView";
import type { ModelsDir } from "./bindings/ModelsDir";
import type { NativeCloudSyncStatus } from "./bindings/NativeCloudSyncStatus";
import type { NoteBacklink } from "./bindings/NoteBacklink";
import type { NoteVersion } from "./bindings/NoteVersion";
import type { PaddleOcrStatus } from "./bindings/PaddleOcrStatus";
import type { PodcastLine } from "./bindings/PodcastLine";
import type { ProviderBalance } from "./bindings/ProviderBalance";
import type { ProxyMode } from "./bindings/ProxyMode";
import type { ProxyProbe } from "./bindings/ProxyProbe";
import type { ProxySettings } from "./bindings/ProxySettings";
import type { ProxyView } from "./bindings/ProxyView";
import type { QuizAnswerRecorded } from "./bindings/QuizAnswerRecorded";
import type { QuizConfidence } from "./bindings/QuizConfidence";
import type { QuizImportPreview } from "./bindings/QuizImportPreview";
import type { RemoteSyncStatus } from "./bindings/RemoteSyncStatus";
import type { RemoteSyncTest } from "./bindings/RemoteSyncTest";
import type { RequestHeaders } from "./bindings/RequestHeaders";
import type { RerankTest } from "./bindings/RerankTest";
import type { ResegmentOutcome } from "./bindings/ResegmentOutcome";
import type { ReviewAppendix } from "./bindings/ReviewAppendix";
import type { ReviewBook } from "./bindings/ReviewBook";
import type { ReviewChapter } from "./bindings/ReviewChapter";
import type { ReviewEvent } from "./bindings/ReviewEvent";
import type { ReviewFlashCard } from "./bindings/ReviewFlashCard";
import type { ReviewFormula } from "./bindings/ReviewFormula";
import type { ReviewGlossary } from "./bindings/ReviewGlossary";
import type { ReviewOutcome } from "./bindings/ReviewOutcome";
import type { ReviewPodcast } from "./bindings/ReviewPodcast";
import type { ReviewPoint } from "./bindings/ReviewPoint";
import type { ReviewProgress } from "./bindings/ReviewProgress";
import type { ReviewRound } from "./bindings/ReviewRound";
import type { ReviewSource } from "./bindings/ReviewSource";
import type { SavedNoteImage } from "./bindings/SavedNoteImage";
import type { SemanticBackend } from "./bindings/SemanticBackend";
import type { SemanticStatus } from "./bindings/SemanticStatus";
import type { SemanticTest } from "./bindings/SemanticTest";
import type { SlideFormulaStatus } from "./bindings/SlideFormulaStatus";
import type { SrsParamsInfo } from "./bindings/SrsParamsInfo";
import type { Subscription } from "./bindings/Subscription";
import type { TranslateOutcome } from "./bindings/TranslateOutcome";
import type { TranslationRow } from "./bindings/TranslationRow";
import type { UpdateCheck } from "./bindings/UpdateCheck";
import type { VideoProgress } from "./bindings/VideoProgress";
import type { WeakConcept } from "./bindings/WeakConcept";

import type { IndexProgress } from "./bindings/IndexProgress";
import type { CodeCheck } from "./bindings/CodeCheck";
import type { CodeCheckResult } from "./bindings/CodeCheckResult";
import type { CodeChunk } from "./bindings/CodeChunk";
import type { CodeImage } from "./bindings/CodeImage";
import type { CodeLang } from "./bindings/CodeLang";
import type { CodeMissing } from "./bindings/CodeMissing";
import type { CodePackage } from "./bindings/CodePackage";
import type { CodeResult } from "./bindings/CodeResult";
import type { CodeStatus } from "./bindings/CodeStatus";
import type { CodeTable } from "./bindings/CodeTable";
import type { CodeTask } from "./bindings/CodeTask";
import type { CodeTest } from "./bindings/CodeTest";
import type { CodeRunEvent } from "./bindings/CodeRunEvent";
import type { CodeRunInput } from "./bindings/CodeRunInput";
import type { CodeRuntimeStatus } from "./bindings/CodeRuntimeStatus";
import type { CodeScanProgress } from "./bindings/CodeScanProgress";
import type { CodeScanReport } from "./bindings/CodeScanReport";
import type { CodeSnippet } from "./bindings/CodeSnippet";
import type { LectureCode } from "./bindings/LectureCode";
import type { LocalLlmModel } from "./bindings/LocalLlmModel";
import type { LocalLlmSpeed } from "./bindings/LocalLlmSpeed";
import type { LocalLlmStatus } from "./bindings/LocalLlmStatus";
import type { LocalRewriteOffer } from "./bindings/LocalRewriteOffer";
import type { LocalRewriteProgress } from "./bindings/LocalRewriteProgress";
import type { LocalRewriteReport } from "./bindings/LocalRewriteReport";
import type { LocalModelInfo } from "./bindings/LocalModelInfo";
import type { MediaState } from "./bindings/MediaState";
import type { PaperQuestion } from "./bindings/PaperQuestion";
import type { RemoteDevice } from "./bindings/RemoteDevice";
import type { RunState } from "./bindings/RunState";
import type { UploadKind } from "./bindings/UploadKind";
import type { Speaker } from "./bindings/Speaker";
export type {
  AiPromptTemplate,
  AnalyzeEvent,
  AnalyzeProgress,
  BalanceVendor,
  BatchImport,
  BilibiliQrState,
  BilibiliQrTicket,
  BoardDiscussion,
  BoardNote,
  CalibrationRow,
  CardHistory,
  CardImportPreview,
  CardMark,
  ChaoxingCourse,
  ChaoxingVideo,
  CodeCheck,
  CodeCheckResult,
  CodeChunk,
  CodeImage,
  CodeLang,
  CodeMissing,
  CodePackage,
  CodeResult,
  CodeStatus,
  CodeTable,
  CodeTask,
  CodeTest,
  CodeRunEvent,
  CodeRunInput,
  CodeRuntimeStatus,
  CodeScanProgress,
  CodeScanReport,
  CodeSnippet,
  ConceptDue,
  ConceptMastery,
  ConceptOccurrence,
  ConceptRoute,
  ContinueRow,
  CourseConcept,
  CourseKnowledge,
  CourseKnowledgeGroup,
  CourseTotal,
  DayTotal,
  DownloadJob,
  DownloadRequest,
  DownloadStatus,
  DownloadSubtitleState,
  DueCard,
  FeynmanEvidence,
  FolderVideo,
  GlossaryTerm,
  HardSubProgress,
  ImportFailure,
  ImportProblem,
  ImportStages,
  LectureCode,
  LectureEstimate,
  LocalLlmModel,
  LocalLlmSpeed,
  LocalLlmStatus,
  LocalRewriteOffer,
  LocalRewriteProgress,
  LocalRewriteReport,
  OnlineLectureResult,
  OfflineCopy,
  OfflineProgress,
  OnlineStream,
  StreamTrack,
  MistakeCard,
  MistakeVariant,
  VariantAnswered,
  MockExamPaper,
  MockExamResult,
  MockExamSummary,
  SyllabusBrief,
  SyllabusConcept,
  SyllabusCourse,
  SyllabusEntry,
  SyllabusHit,
  SyllabusItem,
  SyllabusLevel,
  SyllabusPreview,
  SyllabusState,
  InkAnchor,
  InkColor,
  InkStroke,
  HandoutInk,
  SlideInkChange,
  SlideInkPage,
  SlideImages,
  SlideImagesProgress,
  UploadKind,
  SyllabusView,
  ModelsDir,
  NativeCloudSyncStatus,
  NoteBacklink,
  NoteVersion,
  PaddleOcrStatus,
  PodcastLine,
  ProviderBalance,
  ProxyMode,
  ProxyProbe,
  ProxySettings,
  ProxyView,
  QuizAnswerRecorded,
  QuizConfidence,
  QuizImportPreview,
  RemoteSyncStatus,
  RemoteSyncTest,
  RequestHeaders,
  RerankTest,
  ResegmentOutcome,
  ReviewAppendix,
  ReviewBook,
  ReviewChapter,
  ReviewEvent,
  ReviewFlashCard,
  ReviewFormula,
  ReviewGlossary,
  ReviewOutcome,
  ReviewPodcast,
  ReviewPoint,
  ReviewProgress,
  ReviewRound,
  ReviewSource,
  SavedNoteImage,
  SemanticBackend,
  SemanticStatus,
  SemanticTest,
  SlideFormulaStatus,
  SrsParamsInfo,
  Subscription,
  TranslateOutcome,
  TranslationRow,
  UpdateCheck,
  VideoProgress,
  WeakConcept,
};

export interface WhisperModel {
  id: string;
  display_name: string;
  size_bytes: number;
  url: string;
  /** 这台设备放得下（手机上按可用内存判断）。旧后端没有这个字段，当作放得下。 */
  fits_memory?: boolean;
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

/** 概念的一处出现（带视频标题，供点击跳转）。 */

/**
 * 课件提取进度。`fetch` 是在线看的讲次先从 B 站取画面（字节数），`sample` 是降采样通读整段视频（耗时大头，total 为估算的采样帧数，
 * 拿不到时长时为 0），`capture` 是逐页截全分辨率图（total 为页数）。
 */
export interface SlidesProgress {
  phase: "fetch" | "sample" | "capture";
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

/** 这一讲导入的 PPT 现在的情况：一共几页、对上了几页课件、还有几页课件没认字所以对不上。 */
export interface SlideDeckStatus {
  fileName: string;
  pages: number;
  matchedPages: number;
  matchedSlides: number;
  slidesWaitingOcr: number;
  totalSlides: number;
}

/** 字幕翻译进度：已翻 / 待翻句数。 */
/**
 * 从画面读字幕的进度：找字幕位置（截了几帧）→ 扫描画面（读了几帧）→ 认字（认了几句）
 * → AI 纠正形近字（百分比）。
 */

export interface TranslateProgress {
  /** glossary：从讲稿里挑术语；translate：逐批翻译；polish：检查后改有问题的句子。 */
  phase: "glossary" | "translate" | "polish";
  done: number;
  total: number;
}

/** 一门课翻成某种语言时用的术语表。 */
export interface TranslationGlossary {
  courseId: string;
  lang: string;
  terms: GlossaryTerm[];
}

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
export type SemanticLocalModel = LocalModelInfo;

/** 后台建语义索引的进度（`semantic-index:progress` 事件也是这个形状）。 */
export type SemanticIndexProgress = IndexProgress;

/** 设置 → 多设备同步：网盘上看到的另一台设备。 */
export type RemoteSyncDevice = RemoteDevice;

export type RemoteSyncReport = {
  pushed: number;
  pulled: number;
  applied: number;
  parked: number;
  pending: number;
};

export type RemoteSyncRunState = RunState;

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

/** 视频和课件图的上传进度（`remote-sync:media` 事件也是这个形状）。 */
export type RemoteSyncMediaState = MediaState;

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

export type SrsOptimizeOutcome =
  | { kind: "notEnough"; availableItems: number; minItems: number }
  | { kind: "alreadyOptimal"; rmse: number }
  | { kind: "updated"; rmse: number; previousRmse: number; reviewCount: number; cardCount: number };

/** 模拟考卷子上的一道题：题目原样（前端清洗后渲染），带出处和归到的知识点。 */
export type MockExamQuestion = PaperQuestion;

/** 交卷时一道题的结果；blank 是没答。 */
export interface MockExamAnswer {
  video_id: string;
  stem: string;
  type: string;
  outcome: "correct" | "partial" | "wrong" | "blank";
  elapsed_ms: number;
  concept_id: string | null;
  /** 答的是什么（没答是空）：出错题变式时看当时想错在哪。 */
  answer: string | null;
  /** 照错题新出的题是哪道变式。 */
  variant_id: string | null;
}

/** 课堂讨论里谁在说：老师、同学甲（提问）、同学乙（说出常见的想错处）。 */
export type BoardSpeaker = Speaker;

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

export interface ManualImportResult {
  added: number;
  /** 复习卡：这一讲里已经有同一正面的，跳过。 */
  skipped: number;
  problems: ImportProblem[];
}
