// 下面这些类型由 Rust 结构体生成（ts-rs，见 src-tauri/Cargo.toml），不要在这里手写。
import type { AgentStopReason } from "./ipc/bindings/AgentStopReason";
import type { AskEvent } from "./ipc/bindings/AskEvent";
import type { AssistantAction } from "./ipc/bindings/AssistantAction";
import type { AssistantContext } from "./ipc/bindings/AssistantContext";
import type { AssistantEvent } from "./ipc/bindings/AssistantEvent";
import type { AssistantReply } from "./ipc/bindings/AssistantReply";
import type { AttachedItem } from "./ipc/bindings/AttachedItem";
import type { AttachedKind } from "./ipc/bindings/AttachedKind";
import type { BilibiliFavoriteProbeEvent } from "./ipc/bindings/BilibiliFavoriteProbeEvent";
import type { ChatMessage } from "./ipc/bindings/ChatMessage";
import type { Citation } from "./ipc/bindings/Citation";
import type { CleanupResult } from "./ipc/bindings/CleanupResult";
import type { CommentEntry } from "./ipc/bindings/CommentEntry";
import type { CommentSection } from "./ipc/bindings/CommentSection";
import type { Course } from "./ipc/bindings/Course";
import type { CourseColor } from "./ipc/bindings/CourseColor";
import type { DanmakuEntry } from "./ipc/bindings/DanmakuEntry";
import type { ExplanationHit } from "./ipc/bindings/ExplanationHit";
import type { ExplanationResult } from "./ipc/bindings/ExplanationResult";
import type { FeynmanAttempt } from "./ipc/bindings/FeynmanAttempt";
import type { FeynmanResult } from "./ipc/bindings/FeynmanResult";
import type { FeynmanTopic } from "./ipc/bindings/FeynmanTopic";
import type { TeachPlan } from "./ipc/bindings/TeachPlan";
import type { TeachReply } from "./ipc/bindings/TeachReply";
import type { TeachTurn } from "./ipc/bindings/TeachTurn";
import type { ExamAnswer } from "./ipc/bindings/ExamAnswer";
import type { Folder } from "./ipc/bindings/Folder";
import type { GlobalSearchHit } from "./ipc/bindings/GlobalSearchHit";
import type { HighlightSegment } from "./ipc/bindings/HighlightSegment";
import type { ItemRef } from "./ipc/bindings/ItemRef";
import type { Job } from "./ipc/bindings/Job";
import type { LlmProfile } from "./ipc/bindings/LlmProfile";
import type { ModelCapabilities } from "./ipc/bindings/ModelCapabilities";
import type { ModelInfo } from "./ipc/bindings/ModelInfo";
import type { ModelList } from "./ipc/bindings/ModelList";
import type { ObsidianApplyResult } from "./ipc/bindings/ObsidianApplyResult";
import type { ObsidianCapabilities } from "./ipc/bindings/ObsidianCapabilities";
import type { ObsidianConfig } from "./ipc/bindings/ObsidianConfig";
import type { ObsidianConfigView } from "./ipc/bindings/ObsidianConfigView";
import type { ObsidianPreset } from "./ipc/bindings/ObsidianPreset";
import type { ObsidianStatus } from "./ipc/bindings/ObsidianStatus";
import type { ObsidianTestResult } from "./ipc/bindings/ObsidianTestResult";
import type { ObsidianUndo } from "./ipc/bindings/ObsidianUndo";
import type { PlaylistEpisode } from "./ipc/bindings/PlaylistEpisode";
import type { BilibiliHit } from "./ipc/bindings/BilibiliHit";
import type { PlaylistInfo } from "./ipc/bindings/PlaylistInfo";
import type { ProbeResult } from "./ipc/bindings/ProbeResult";
import type { ProviderKind } from "./ipc/bindings/ProviderKind";
import type { QuizGrade } from "./ipc/bindings/QuizGrade";
import type { QuizQuestion } from "./ipc/bindings/QuizQuestion";
import type { QuizSetStyle } from "./ipc/bindings/QuizSetStyle";
import type { QuizSkill } from "./ipc/bindings/QuizSkill";
import type { QuizStyle } from "./ipc/bindings/QuizStyle";
import type { RagAnswer } from "./ipc/bindings/RagAnswer";
import type { RelinkResult } from "./ipc/bindings/RelinkResult";
import type { SearchHit } from "./ipc/bindings/SearchHit";
import type { SearchResult } from "./ipc/bindings/SearchResult";
import type { StorageUsage } from "./ipc/bindings/StorageUsage";
import type { SubtitleMissing } from "./ipc/bindings/SubtitleMissing";
import type { SubtitleTrack } from "./ipc/bindings/SubtitleTrack";
import type { TaskRouting } from "./ipc/bindings/TaskRouting";
import type { ToolExecutionStatus } from "./ipc/bindings/ToolExecutionStatus";
import type { TranscriptSearch } from "./ipc/bindings/TranscriptSearch";
import type { TranscriptSegment } from "./ipc/bindings/TranscriptSegment";
import type { TrashedVideo } from "./ipc/bindings/TrashedVideo";
import type { Video } from "./ipc/bindings/Video";
import type { VideoListItem } from "./ipc/bindings/VideoListItem";

import type { ConceptHit } from "./ipc/bindings/ConceptHit";
import type { Usage } from "./ipc/bindings/Usage";
import type { VideoEmote } from "./ipc/bindings/VideoEmote";
export type {
  AgentStopReason,
  AskEvent,
  AssistantAction,
  AssistantContext,
  AssistantEvent,
  AssistantReply,
  AttachedItem,
  AttachedKind,
  BilibiliFavoriteProbeEvent,
  ChatMessage,
  Citation,
  CleanupResult,
  CommentEntry,
  CommentSection,
  Course,
  CourseColor,
  DanmakuEntry,
  ExplanationHit,
  ExplanationResult,
  FeynmanAttempt,
  FeynmanResult,
  FeynmanTopic,
  TeachPlan,
  TeachReply,
  TeachTurn,
  ExamAnswer,
  Folder,
  GlobalSearchHit,
  HighlightSegment,
  ItemRef,
  Job,
  LlmProfile,
  ModelCapabilities,
  ModelInfo,
  ModelList,
  ObsidianApplyResult,
  ObsidianCapabilities,
  ObsidianConfig,
  ObsidianConfigView,
  ObsidianPreset,
  ObsidianStatus,
  ObsidianTestResult,
  ObsidianUndo,
  PlaylistEpisode,
  BilibiliHit,
  PlaylistInfo,
  ProbeResult,
  ProviderKind,
  QuizGrade,
  QuizQuestion,
  QuizSetStyle,
  QuizSkill,
  QuizStyle,
  RagAnswer,
  RelinkResult,
  SearchHit,
  SearchResult,
  StorageUsage,
  SubtitleMissing,
  SubtitleTrack,
  TaskRouting,
  ToolExecutionStatus,
  TranscriptSearch,
  TranscriptSegment,
  TrashedVideo,
  Video,
  VideoListItem,
};

/** 课程颜色标记的预设色板，与后端 COURSE_COLORS 一致。 */
export const COURSE_COLORS = [
  "red",
  "orange",
  "yellow",
  "green",
  "teal",
  "blue",
  "purple",
  "pink",
] as const satisfies readonly CourseColor[];

/** 一个 B 站表情：文本标记（如 `[doge]`）→ 图片 URL。size 1 小表情 / 2 大表情。 */
export type CommentEmote = VideoEmote;

/** B站当前登录账号创建的收藏夹。id 是完整 media_id。 */
export interface BilibiliFavoriteFolder {
  id: string;
  title: string;
  media_count: number;
  is_private: boolean;
}

/** 收藏夹中可导入的普通视频；page_count 是该视频的分 P 总数。 */
export interface BilibiliFavoriteMedia {
  bvid: string;
  url: string;
  title: string;
  uploader: string | null;
  duration_ms: number | null;
  page_count: number;
  fav_time: number | null;
}

/** 收藏夹完整分页结果；skipped_count 是失效或非视频条目数。 */
export interface BilibiliFavoriteInfo {
  folder_id: string;
  title: string;
  total_count: number;
  items: BilibiliFavoriteMedia[];
  skipped_count: number;
}

/** 收藏夹读取期间的逐页进度。 */
export interface BilibiliFavoriteProbeProgress {
  type: "progress";
  page: number;
  fetched_count: number;
  total_count: number;
  skipped_count: number;
  has_more: boolean;
}

export interface Chapter {
  id: number;
  video_id: string;
  title: string;
  summary: string | null;
  start_ms: number;
  end_ms: number;
  order_index: number;
}

export type AiTask = "chapters" | "notes" | "quiz" | "mindmap";

export interface Slide {
  id: number;
  video_id: string;
  /** 空的是从别的设备同步来、图还没取到这台设备上。 */
  image_path: string;
  composed_path: string | null;
  start_ms: number;
  end_ms: number | null;
  page_no: number;
  ocr_text: string | null;
  /** 文字换成了导入的 PPT 第几页的原文（从 1 起）；null 是 OCR 认的或还没认。 */
  deck_page?: number | null;
  /** 截这张图时裁掉的黑边（占原视频画面的比例）；null 是没裁。 */
  crop_top?: number | null;
  crop_right?: number | null;
  crop_bottom?: number | null;
  crop_left?: number | null;
}

export interface Screenshot {
  id: number;
  video_id: string;
  image_path: string;
  at_ms: number;
  created_at: number;
}

export interface Clip {
  id: number;
  video_id: string;
  start_ms: number;
  end_ms: number;
  note: string;
  created_at: number;
}

// ---------- 全局助手 ----------

/** 助手对话里的一轮。工具往返也在里面，原样传回后端即可继续追问。 */
export type AssistantMessage = ChatMessage;

/** 一次模型请求的 token 用量（与后端 llm::Usage 对应）。 */
export type AssistantUsage = Usage;

export type ExplanationConcept = ConceptHit;

