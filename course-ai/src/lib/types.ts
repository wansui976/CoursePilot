export interface Course {
  id: string;
  name: string;
  root_path: string;
  cover_image: string | null;
  created_at: number;
  updated_at: number;
  /** 课程下的视频数（未删除）。后端列表接口聚合返回。 */
  video_count: number;
  /** 手动排序位置，越小越靠前；null = 还没排过（排最前）。列表接口已按它排好。 */
  sort_order: number | null;
  /** 颜色标记；null = 不标。 */
  color: CourseColor | null;
  /** 课程里的文件夹数（侧栏据此决定要不要给展开箭头）。旧数据 / 测试桩里可能没有。 */
  folder_count?: number;
}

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
] as const;
export type CourseColor = (typeof COURSE_COLORS)[number];

/** 字幕没拿到的原因：这一集没有该语言的轨 / 一直被限流 / 别的原因没下成。 */
export type SubtitleMissing = "skipped" | "rateLimited" | "failed";

export interface Video {
  id: string;
  course_id: string;
  title: string;
  source_type: "local" | "url" | "bilibili";
  source_uri: string | null;
  file_path: string;
  duration_ms: number | null;
  width: number | null;
  height: number | null;
  order_index: number;
  data_dir: string;
  processed_status: "pending" | "processing" | "done" | "failed";
  created_at: number;
  subtitle_path?: string | null;
  subtitle_lang?: string | null;
  // 视频级字幕 AI 纠错偏好（B站导入时勾选）；缺省/NULL = 跟随全局设置。
  subtitle_autocorrect?: boolean | null;
  /** 下载时请求了字幕却没拿到的原因；文稿页据此说明文稿是语音识别生成的。只存本机。 */
  subtitle_missing?: SubtitleMissing | null;
  // 自带黑边四边裁剪占比（0~1），导入时 cropdetect 探测；缺省/NULL=无黑边。
  crop_top?: number | null;
  crop_right?: number | null;
  crop_bottom?: number | null;
  crop_left?: number | null;
  // B 站分 P 的 cid：弹幕接口按它寻址；导入时反查到会落回库里。
  bilibili_cid?: string | null;
  /** 所在文件夹；null = 课程根目录（指向已不存在文件夹的由后端归一成 null）。 */
  folder_id?: string | null;
}

/** 课程里的文件夹（纯逻辑分组，不动磁盘文件）。 */
export interface Folder {
  id: string;
  course_id: string;
  /** 上级文件夹；null = 课程根目录。后端已归一化（不悬空、不成环）。 */
  parent_id: string | null;
  name: string;
  color: CourseColor | null;
  /** 与同课程视频共用的先序编号：同一层按它排就是界面顺序。 */
  order_index: number;
  created_at: number;
  updated_at: number;
}

/** 课程搜索的一条结果：一个视频，以及它在标题 / 笔记 / 文稿里的命中。 */
export interface SearchHit {
  video_id: string;
  title: string;
  folder_id: string | null;
  title_match: boolean;
  /** 笔记里第一处命中的上下文（已去掉 Markdown 符号）；没命中为 null。 */
  note_snippet: string | null;
  /** 文稿命中的前几条；transcript_count 是总数。 */
  transcript_hits: { start_ms: number; snippet: string }[];
  transcript_count: number;
}

/** 命令面板里的全局搜索：哪门课的哪条命中。 */
export interface GlobalSearchHit extends SearchHit {
  course_id: string;
  course_name: string;
}

export interface SearchResult {
  hits: SearchHit[];
  /** 这次是否也搜了文稿（跟随设置「也搜文稿」）。 */
  transcripts_included: boolean;
}

/** 树上的一项：文件夹或视频。移动、排序接口用它指认对象。 */
export interface ItemRef {
  kind: "folder" | "video";
  id: string;
}

/** 一条弹幕。按 start_ms 排期，mode 决定滚动/顶部/底部。 */
export interface DanmakuEntry {
  mode: "scroll" | "top" | "bottom";
  start_ms: number;
  text: string;
  /** 弹幕颜色（#RRGGBB）；null = B 站默认白。 */
  color: string | null;
  font_size: number | null;
}

/** 一条评论：根评论（parent_rpid 为 null）或楼中楼回复。只作静态展示。 */
export interface CommentEntry {
  /** B 站评论 id（超出 JS 安全整数，后端转成字符串）。 */
  rpid: string | null;
  author: string;
  text: string;
  like_count: number;
  /** 评论时间（Unix 秒）。 */
  ctime: number;
  /** 所属根评论的 rpid；null = 根评论本身。 */
  parent_rpid: string | null;
  /** 根评论的回复总数（回复恒为 0）。 */
  reply_count: number;
  /** 「回复另一条回复」时的直接父回复 rpid；直接回复根评论时 = parent_rpid。 */
  direct_parent_rpid: string | null;
  /** B 站头像图 URL；可能为空。 */
  avatar: string | null;
}

/** 一个 B 站表情：文本标记（如 `[doge]`）→ 图片 URL。size 1 小表情 / 2 大表情。 */
export interface CommentEmote {
  text: string;
  url: string;
  size: number;
}

/** 评论区整体：评论平铺列表 + 表情映射（渲染时把标记替换成图片）。 */
export interface CommentSection {
  comments: CommentEntry[];
  emotes: CommentEmote[];
}

/**
 * 视频列表里的一条，比 Video 多一件事：库里到底有没有文稿。
 *
 * 菜单要靠它决定给「重新纠错」还是「开始处理」。自带字幕的视频在下载完当场就打上了
 * 字幕标记，那时流水线还没跑、一个字都没有——只看标记的话，菜单会对着一份不存在的
 * 文稿提议纠错，而那恰恰是唯一需要「开始处理」的情形。只有列表接口返回它。
 */
export interface VideoListItem extends Video {
  has_transcript: boolean;
}

export interface SubtitleTrack {
  lang: string;
  name: string;
  auto: boolean;
}

export interface ProbeResult {
  title: string;
  tracks: SubtitleTrack[];
  qualities: number[];
}

/** 播放列表/合集里的一集。 */
export interface PlaylistEpisode {
  url: string;
  title: string;
  duration_ms: number | null;
}

/** 播放列表/合集探测结果。 */
export interface PlaylistInfo {
  title: string;
  episodes: PlaylistEpisode[];
}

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

export type BilibiliFavoriteProbeEvent =
  | BilibiliFavoriteProbeProgress
  | { type: "done"; info: BilibiliFavoriteInfo }
  | { type: "error"; message: string }
  | { type: "cancelled" };

export interface TranscriptSegment {
  id: number;
  video_id: string;
  segment_idx: number;
  start_ms: number;
  end_ms: number;
  text: string;
}

export interface TrashedVideo {
  id: string;
  title: string;
  course_id: string;
  course_name: string;
  duration_ms: number | null;
  deleted_at: number;
  expires_at: number;
}

export interface Job {
  id: string;
  video_id: string;
  stage: string;
  status: "pending" | "running" | "done" | "failed" | "canceled";
  progress: number;
  message: string | null;
  started_at: number | null;
  finished_at: number | null;
}

/** 出站协议。老配置里的 "anthropic" 现在按原生 Messages API 走。 */
export type ProviderKind = "openai" | "anthropic" | "gemini" | "ollama" | "azure_openai";

export interface LlmProfile {
  id: string;
  name: string;
  kind: ProviderKind;
  base_url: string;
  model: string;
  /** Azure 的 api-version。 */
  api_version?: string | null;
  /** Azure 的 deployment 名；不填用 model。 */
  deployment?: string | null;
  /** 列模型接口的路径覆盖。 */
  models_path?: string | null;
  /** 单次输出上限（Anthropic 必填、Gemini 可选）。 */
  max_output_tokens?: number | null;
  /** 是否必须填 API Key；Ollama 默认不需要。 */
  key_required?: boolean | null;
  /** 推理模型先思考再回答；缺省为关（思考按输出计费）。目前只对 DeepSeek 官方生效。 */
  thinking?: boolean | null;
}

export interface ModelCapabilities {
  vision: boolean;
  tools: boolean;
  json: boolean;
  reasoning: boolean;
}

/** 一个可选模型及其实测/目录元数据。 */
export interface ModelInfo {
  id: string;
  display_name?: string | null;
  /** 上下文窗口（token）。 */
  context_window?: number | null;
  max_output_tokens?: number | null;
  /** USD / 1M tokens 的参考价。 */
  input_price?: number | null;
  output_price?: number | null;
  /** 按积分计费的服务（WorkBuddy）给的倍率，只用来比贵贱。 */
  credit_multiplier?: number | null;
  capabilities: ModelCapabilities;
  /** provider / catalog / provider+catalog / unknown */
  source: string;
}

export interface ModelList {
  models: ModelInfo[];
  cached: boolean;
  fetched_at: number;
  source: string;
  note?: string | null;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

/** 与后端 `llm::profiles::TaskRouting` 保持一致；缺字段表示回退到第一个配置。 */
export interface TaskRouting {
  notes: string | null;
  chapters: string | null;
  summary: string | null;
  quiz: string | null;
  mindmap: string | null;
  rag: string | null;
  correction: string | null;
  digest: string | null;
  assistant: string | null;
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

/** 出题风格：记忆巩固 / 理解应用 / 找错改错 / 易混辨析 / 考理解。 */
export type QuizStyle = "recall" | "apply" | "correct" | "contrast" | "reason";
/** 「考理解」每题考的推理：比较、反事实、诊断、预测、找证据缺口（后端 `QUIZ_SKILLS`）。 */
export type QuizSkill = "compare" | "counterfactual" | "diagnose" | "predict" | "gap";
/** 题库里一套题的来源：AI 按哪种风格出的，或者是用户自己导入的。 */
export type QuizSetStyle = QuizStyle | "imported";

export interface QuizQuestion {
  /** correct：找错改错（题干是一句带错的话，answer 是改正后的说法）；short：简答。 */
  type: "single" | "multi" | "judge" | "fill" | "correct" | "short";
  stem: string;
  options?: string[];
  answer: string | string[] | boolean;
  explanation?: string;
  ref_ms?: number;
  /** 与 options 一一对应：每个选项为什么对 / 错在哪。 */
  option_notes?: string[];
  /** 改错 / 简答题的判分要点。 */
  key_points?: string[];
  /** 属于哪一套题（旧题库里没有）。 */
  set_id?: string;
  style?: QuizSetStyle;
  /** 「考理解」的题考哪种推理；别的风格没有。 */
  skill?: QuizSkill;
  set_at?: number;
}

/** 改错 / 简答题的判分结果。 */
export interface QuizGrade {
  verdict: "correct" | "partial" | "wrong";
  feedback: string;
  missed: string[];
  /** 交的是照片时，模型从照片里认出的解答。 */
  read?: string;
}

export interface Slide {
  id: number;
  video_id: string;
  image_path: string;
  composed_path: string | null;
  start_ms: number;
  end_ms: number | null;
  page_no: number;
  ocr_text: string | null;
  /** 文字换成了导入的 PPT 第几页的原文（从 1 起）；null 是 OCR 认的或还没认。 */
  deck_page?: number | null;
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

export interface Citation {
  index: number;
  text: string;
  start_ms: number;
  end_ms: number;
  /** 跨视频（课程级/全部）搜索时带来源；单视频搜索为 undefined。 */
  video_id?: string;
  video_title?: string;
  /** 命中来自课件页时带页图路径与页号；字幕命中为 undefined。 */
  slide_image?: string;
  slide_page?: number;
}

/** 文稿搜索框的结果。related：字面上没找到整个查询，给的是部分相符 / 意思相近的内容。 */
export interface TranscriptSearch {
  citations: Citation[];
  related: boolean;
  /** 写着这个词的地方比给出来的多（只列了前面一部分）。 */
  truncated?: boolean;
}

export interface RagAnswer {
  answer: string;
  citations: Citation[];
}

export interface RelinkResult {
  total: number;
  relinked: number;
  ambiguous: string[];
  missing: string[];
}

/** 问答流式事件：与后端 rag::AskEvent 对应（tag = "type"）。 */
export type AskEvent =
  | { type: "status"; text: string }
  | { type: "reasoning"; delta: string }
  | { type: "token"; delta: string }
  | { type: "citations"; citations: Citation[] }
  | { type: "done"; answer: string }
  | { type: "error"; message: string };

// ---------- 全局助手 ----------

/** 助手对话里的一轮。工具往返也在里面，原样传回后端即可继续追问。 */
export interface AssistantMessage {
  role: string;
  content: string;
  tool_calls?: { id: string; name: string; arguments: string }[];
  tool_call_id?: string;
}

/**
 * 助手想让界面做的事。
 *
 * 分两类，界面必须区别对待：`open_video` / `seek_to` 是待点击导航动作，工具调用本身不会直接执行；
 * 其余 `propose_*` 是**提案**——后端一个字节都没改，必须渲染成确认卡，用户点了才落地。
 */
export type AssistantAction =
  | {
      kind: "open_video";
      course_id?: string | null;
      video_id: string;
      title: string;
      at_ms?: number | null;
    }
  | { kind: "seek_to"; at_ms: number }
  | {
      kind: "propose_rename";
      video_id: string;
      course_id?: string;
      course_name?: string | null;
      current_title: string;
      new_title: string;
    }
  | {
      kind: "propose_delete";
      video_id: string;
      course_id?: string;
      course_name?: string | null;
      title: string;
    }
  | {
      kind: "propose_setting";
      key: string;
      label: string;
      current?: string | null;
      value: string;
    }
  | {
      kind: "propose_import";
      url: string;
      title: string;
      course_id?: string | null;
      course_name?: string | null;
    }
  | { kind: "propose_create_course"; name: string; root_path: string }
  | {
      kind: "propose_rename_course";
      course_id: string;
      current_name: string;
      new_name: string;
    }
  /** 主题不走确认卡：无破坏性、一眼可见、再说一句就能改回来。 */
  | { kind: "set_theme"; pref: "dark" | "light" | "auto" }
  /** 提案：把生成好的 Markdown 追加进某视频的笔记。用户确认才写入，预览内容已包含在内。 */
  | {
      kind: "propose_create_note";
      video_id: string;
      video_title: string;
      topic: string;
      markdown: string;
    }
  /** 提案：新建一张复习卡。用户确认才由前端加卡，题面和答案都在提案里。 */
  | {
      kind: "propose_create_card";
      video_id: string;
      video_title: string;
      front: string;
      back: string;
      at_ms?: number | null;
    }
  /** 提案：修改 Obsidian 笔记。用户确认才由前端调写入命令，后端会再校验版本。 */
  | {
      kind: "propose_obsidian_edit";
      path: string;
      heading?: string | null;
      operation: "create" | "replace" | "append" | "prepend";
      content: string;
      base_hash?: string | null;
      vault_name: string;
      /** 改之前这一节的原文（新建时为空），确认卡画「改前 / 改后」用。 */
      previous?: string | null;
    }
  /** 提案：记住一句关于用户的话（replaces 有值时是改掉已有的那条）。用户确认才存。 */
  | {
      kind: "propose_remember";
      content: string;
      replaces?: string | null;
      /** 被改的那条原来写的什么。 */
      previous?: string | null;
    }
  /** 提案：忘掉一条记忆。 */
  | { kind: "propose_forget"; id: string; content: string };

/** Obsidian MCP 预设。 */
export type ObsidianPreset = "local_rest_api" | "cyanheads" | "custom";

export interface ObsidianConfig {
  enabled: boolean;
  preset: ObsidianPreset;
  transport: string;
  url: string;
  write_enabled: boolean;
  write_path_prefix: string;
  tls_skip_verify: boolean;
  allow_custom_host: boolean;
  /** 新建笔记的路径模板：{course} {lecture} {title} {date}。 */
  note_path_template: string;
  /** 课程问答时参考用户自己的笔记（会发给大模型服务，默认关）。 */
  use_in_answers?: boolean;
  /** 每天把学习记录写进 Obsidian 日记。 */
  daily_log_enabled?: boolean;
  /** 日记路径模板，只认 {date}。 */
  daily_note_template?: string;
  /** vault 在本机的文件夹（绝对路径）。填了才能把图片、课件页当附件带过去、导出白板。 */
  vault_dir?: string;
  /** 附件放在 vault 里的哪个目录（相对路径）。 */
  attachment_dir?: string;
}

export interface ObsidianConfigView extends ObsidianConfig {
  /** 只回布尔；API Key 本身永远不回传前端。 */
  has_token: boolean;
}

export interface ObsidianCapabilities {
  search: boolean;
  read: boolean;
  list: boolean;
  create: boolean;
  update_section: boolean;
  server: string;
  tool_count: number;
}

export interface ObsidianTestResult {
  ok: boolean;
  server: string;
  tool_count: number;
  capabilities: ObsidianCapabilities;
  latency_ms: number;
  error?: string | null;
}

export interface ObsidianApplyResult {
  path: string;
  operation: string;
  heading?: string | null;
  message: string;
  /** 改小节后可以撤销；新建没有（不能删笔记）。 */
  undo?: ObsidianUndo | null;
}

/** Obsidian 现在连得上吗（设置页顶上的状态行）。 */
export type ObsidianStatus =
  | { state: "disabled" }
  | { state: "online"; server: string }
  | { state: "offline"; message: string };

/** 撤销一次小节修改：改前这一节的全文，以及写完后整篇的指纹（期间又被改过就不撤）。 */
export interface ObsidianUndo {
  path: string;
  heading: string;
  previous: string;
  after_hash: string;
}

export type AgentStopReason =
  | "completed"
  | "summarized_after_limit"
  | "canceled"
  | "limit_reached";

export type ToolExecutionStatus = "completed" | "failed" | "canceled";

/** 一次模型请求的 token 用量（与后端 llm::Usage 对应）。 */
export interface AssistantUsage {
  prompt_tokens: number;
  cached_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
}

export interface AssistantReply {
  answer: string;
  /** Agent 的唯一终态。可选是为了兼容尚未返回该字段的旧后端。 */
  stop_reason?: AgentStopReason;
  canceled: boolean;
  /**
   * 工具轮次或上下文预算封顶后，额外的无工具总结仍没有给出可用答复。此时 answer 多半只是某一轮的
   * 过场话（「我先查一下课程列表」），甚至是空串；总结成功时该字段为 false。
   */
  hit_turn_limit: boolean;
  actions: AssistantAction[];
  turns: number;
  tools_used: string[];
  /** 整轮全部模型请求的 token 用量合计。端点不报则为 null，界面不应显示成零消耗。 */
  usage: AssistantUsage | null;
  history: AssistantMessage[];
}

/**
 * 助手流式事件：与后端 commands::assistant::AssistantEvent 对应（tag = "type"）。
 *
 * `turn` 是必须处理的一条：助手是个多轮循环，答案**逐轮替换**而不是追加，
 * 收到新的一轮就要把已显示的正文清空，否则会拼出一段谁也没说过的话。
 */
export type AssistantEvent =
  | { type: "started" }
  | { type: "turn"; turn: number }
  | { type: "reasoning"; delta: string }
  | { type: "token"; delta: string }
  | { type: "tool"; call_id: string; name: string }
  | {
      type: "tool_finished";
      call_id: string;
      name: string;
      /** 可选是为了兼容尚未返回类型化状态的旧后端。 */
      status?: ToolExecutionStatus;
      canceled: boolean;
    }
  /** 工具链撞到轮次/预算上限，转入强制总结；到 done 为止界面应显示进行中状态。 */
  | { type: "turn_limit" }
  | { type: "done"; reply: AssistantReply }
  | { type: "error"; message: string };

/** 助手当前看到的界面状态，让「这个视频」这类说法能落到具体对象上。 */
export interface AssistantContext {
  course_id?: string | null;
  video_id?: string | null;
  position_ms?: number | null;
}

/** 拍题找讲解的一处结果：与后端 pipeline::explain::ExplanationHit 对应。 */
export interface ExplanationHit {
  video_id: string;
  video_title: string;
  start_ms: number;
  end_ms: number;
  /** 命中的那句字幕 / 课件文字；画面命中时为空。 */
  snippet: string;
  slide_image: string | null;
  slide_page: number | null;
  /** picture：画面对上了课件页；text：题目文字命中。 */
  matched_by: "picture" | "text";
  /** 「最相关」还是「可能相关」。 */
  strong: boolean;
}

export interface ExplanationConcept {
  concept_id: string;
  name: string;
  video_id: string | null;
  start_ms: number | null;
}

export interface ExplanationResult {
  hits: ExplanationHit[];
  concepts: ExplanationConcept[];
}

/** 精华压缩版的一段：与后端 pipeline::highlights::HighlightSegment 对应。 */
export interface HighlightSegment {
  start_ms: number;
  end_ms: number;
  kind: "repeat" | "offtopic" | "chitchat" | "admin" | "filler";
  /** 1 = 很确定可以跳；2 = 大概率；3 = 可能。 */
  level: 1 | 2 | 3;
  reason: string;
}

/** 费曼复述的话题：课程知识点，或视频里的一段（一章）。 */
export type FeynmanTopic =
  | { kind: "concept"; concept_id: string }
  | { kind: "range"; video_id: string; start_ms: number; end_ms: number; title: string };

export interface FeynmanResult {
  covered: { point: string; quote: string }[];
  missed: { point: string; video_id: string | null; ref_ms: number | null }[];
  wrong: { quote: string; correction: string; video_id: string | null; ref_ms: number | null }[];
  comment: string;
}

export interface FeynmanAttempt {
  id: string;
  topic_key: string;
  explanation: string;
  result: FeynmanResult;
  created_at: number;
}

/** 应用私有目录的存储占用（字节）；用于设置 → 存储。 */
export interface StorageUsage {
  total_bytes: number;
  video_bytes: number;
  derived_bytes: number;
  trash_video_bytes: number;
  trash_derived_bytes: number;
  trashed_count: number;
  other_bytes: number;
}

/** 清理未引用媒体的结果（字节）；用于设置 → 存储。 */
export interface CleanupResult {
  deleted_files: number;
  deleted_dirs: number;
  freed_bytes: number;
}
