/** 单个视频的处理流水线与产物：任务、讲稿、AI 产物、课件、片段、导出、弹幕评论。 */
import { invoke } from "./invoke";
import { listen } from "@tauri-apps/api/event";
import type { JSONContent } from "@tiptap/core";
import type { HighlightSegment, QuizGrade, QuizQuestion, QuizStyle } from "../types";
import type {
  AskEvent,
  Chapter,
  ChatMessage,
  Citation,
  Clip,
  CommentSection,
  DanmakuEntry,
  Job,
  LlmProfile,
  ModelList,
  ProviderKind,
  TranscriptSearch,
  RagAnswer,
  Screenshot,
  Slide,
  TranscriptSegment,
  Video,
} from "../types";
import type {
  AiPromptTemplate,
  BoardDiscussion,
  BoardNote,
  NoteBacklink,
  NoteVersion,
  SlideImages,
  SavedNoteImage,
  SlidesProgress,
  SlidesExtractEvent,
  SlidesOcrProgress,
  SlidesOcrEvent,
  SlidesOcrOutcome,
  LectureEstimate,
  HardSubProgress,
  ResegmentOutcome,
  SlideFormulaStatus,
  SlideDeckStatus,
  HandoutInk,
  SlideInkChange,
  SlideInkPage,
  TranslateOutcome,
  TranslateProgress,
  TranslationGlossary,
  GlossaryTerm,
  TranslationRow,
} from "./types";

/** 页边的一条铅笔批注：锚在笔记里的一小段原文上。 */
export interface NoteAnnotation {
  id: string;
  quote: string;
  note: string;
  /** 原文前后各最多 32 个字（去掉空白和记号），老批注是空的。 */
  prefix?: string;
  suffix?: string;
  created_at: number;
}

export const pipeline = {
  process: (videoId: string): Promise<void> =>
    invoke("cmd_process_video", { videoId }),
  /** 排队中的视频挪到队首（正在看它、或在处理队列里点了「优先处理」）。返回它是否在排队。 */
  prioritize: (videoId: string): Promise<boolean> =>
    invoke("cmd_prioritize_processing", { videoId }),
  /** 语音识别能不能用（本地有模型 / 云端填了密钥）；没配好时导入的视频不自动处理。 */
  asrReady: (): Promise<boolean> => invoke("cmd_asr_ready"),
  cancel: (videoId: string): Promise<void> =>
    invoke("cmd_cancel_processing", { videoId }),
  dismiss: (videoId: string): Promise<void> =>
    invoke("cmd_dismiss_processing_video", { videoId }),
  // 已有字幕时「仅重新纠错」：回到原始稿 + 重跑 AI 纠错，不重新识别。
  recorrect: (videoId: string): Promise<void> =>
    invoke("cmd_recorrect_transcript", { videoId }),
  jobs: (videoId: string): Promise<Job[]> =>
    invoke("cmd_list_jobs", { videoId }),
  active: (): Promise<Video[]> => invoke("cmd_list_processing_videos"),
  /** 整条流水线都做完的视频，按完成时间倒序（队列页的「最近完成」）。 */
  recent: (limit = 5): Promise<(Video & { finished_at: number })[]> =>
    invoke("cmd_list_recent_processed_videos", { limit }),
};

export const transcripts = {
  list: (videoId: string): Promise<TranscriptSegment[]> =>
    invoke("cmd_list_transcripts", { videoId }),
  update: (segmentId: number, text: string): Promise<void> =>
    invoke("cmd_update_transcript", { segmentId, text }),
  /**
   * 给视频导入一份字幕文件（SRT / VTT / ASS / SSA），替换现有文稿，返回导入的句数。
   * 传原始字节，编码（UTF-8 / GBK / UTF-16）由后端认。
   */
  importSubtitle: async (videoId: string, file: Blob): Promise<number> => {
    const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
    return invoke("cmd_import_subtitle", { videoId, bytes });
  },
  /**
   * 从画面里认出烧进去的字幕当文稿（只有桌面），替换现有文稿，返回句数。
   * 进度走事件 `hardsub:<videoId>`；开着字幕纠错、配了大模型时认完再纠一遍形近字。
   */
  readHardSubtitles: async (
    videoId: string,
    onProgress?: (progress: HardSubProgress) => void,
  ): Promise<number> => {
    // 先注册监听再 invoke，避免漏掉早到的事件。
    const unlisten = await listen<HardSubProgress>(`hardsub:${videoId}`, (evt) => onProgress?.(evt.payload));
    try {
      return await invoke<number>("cmd_extract_hard_subtitles", { videoId });
    } finally {
      unlisten();
    }
  },
  cancelHardSubtitles: (videoId: string): Promise<void> =>
    invoke("cmd_cancel_hard_subtitles", { videoId }),
  /**
   * 按意思重新断句：大模型只说每行在哪儿断，字一个不改；原来的分行留一份快照。
   * 已有译文会因为原文对不上而重翻。
   */
  resegment: (videoId: string): Promise<ResegmentOutcome> =>
    invoke("cmd_resegment_transcript", { videoId }),
};

export const translation = {
  /**
   * 把讲稿翻成目标语言：先挑术语，再翻还没译的句子，最后检查、改有问题的句子。
   * 已翻且原文没变的句子不重翻，但会按术语表检查。
   */
  run: async (
    videoId: string,
    lang: string,
    requestId: string,
    onProgress?: (progress: TranslateProgress) => void,
    player?: { captionStartMs: number; profileId: string | null; signal: AbortSignal },
  ): Promise<TranslateOutcome> => {
    // 先注册监听再 invoke，避免漏掉早到的事件。
    const unlisten = await listen<{ type: "progress" } & TranslateProgress>(
      `translate:${requestId}`,
      (evt) => {
        if (evt.payload.type === "progress") onProgress?.(evt.payload);
      },
    );
    try {
      if (player?.signal.aborted) throw new DOMException("Canceled", "AbortError");
      return await invoke<TranslateOutcome>("cmd_translate_transcript", {
        videoId, lang, requestId,
        ...(player ? { captionStartMs: player.captionStartMs, profileId: player.profileId } : {}),
      });
    } finally {
      unlisten();
    }
  },
  cancel: (requestId: string): Promise<void> => invoke("cmd_cancel_translation", { requestId }),
  list: (videoId: string, lang: string): Promise<TranslationRow[]> =>
    invoke("cmd_get_translations", { videoId, lang }),
  /** 这个视频所在课程、这种语言的术语表。 */
  glossary: (videoId: string, lang: string): Promise<TranslationGlossary> =>
    invoke("cmd_get_glossary", { videoId, lang }),
  /** 整份替换术语表（空行、重复的原文由后端去掉）。 */
  saveGlossary: (videoId: string, lang: string, terms: GlossaryTerm[]): Promise<TranslationGlossary> =>
    invoke("cmd_save_glossary", { videoId, lang, terms }),
};

export const ai = {
  /**
   * 填空题：字符串对不上的空，问计算引擎是不是数学上相等（「0.5」和「1/2」）。逐空返回；
   * 判断不了、不像数学式的空都是 false。
   */
  fillEquivalent: (given: string[], expected: string[][]): Promise<boolean[]> =>
    invoke("cmd_fill_equivalent", { given, expected }),
  getProfiles: (): Promise<LlmProfile[]> => invoke("cmd_get_llm_profiles"),
  /** 一次提交配置、路由和本次新输入的 Key；后端先写 Key 再落库。 */
  saveProfiles: (
    profilesJson: string,
    routingJson: string,
    keys: Record<string, string> = {},
  ): Promise<void> =>
    invoke("cmd_save_llm_profiles", { profilesJson, routingJson, keys }),
  setApiKey: (profileId: string, apiKey: string): Promise<void> =>
    invoke("cmd_set_api_key", { profileId, apiKey }),
  hasApiKey: (profileId: string): Promise<boolean> =>
    invoke("cmd_has_api_key", { profileId }),
  /**
   * 首次使用向导：一小时课大概要多少 token，以及每个候选模型一小时课花多少钱（美元，查不到价格为 null）。
   * 有两讲以上的用量记录就按自己的算，否则是粗估。
   */
  lectureEstimate: (
    models: { kind: ProviderKind; baseUrl: string; model: string }[],
  ): Promise<LectureEstimate> => invoke("cmd_setup_lecture_estimate", { models }),
  /** 本机默认地址上的 Ollama：在跑就给出已装的模型名（可能为空），没在跑为 null。 */
  detectOllama: (): Promise<string[] | null> => invoke("cmd_detect_ollama"),
  /** 按协议拉取模型列表（带内置目录元数据与 24h 缓存）；`apiKey` 用于还没保存的草稿。 */
  listModels: (
    profile: LlmProfile,
    apiKey?: string | null,
    refresh = false,
  ): Promise<ModelList> =>
    invoke("cmd_list_models", {
      profile,
      ...(apiKey ? { apiKey } : {}),
      refresh,
    }),
  // options：出题用风格、是否接在已有题目后面（「再出一套」）；
  // 笔记用 instruction：用户这次重新生成另外写的要求，只影响这一次。
  generate: (
    videoId: string,
    task: string,
    options?: { style?: QuizStyle; append?: boolean; instruction?: string },
  ): Promise<void> =>
    invoke("cmd_generate_ai", options ? { videoId, task, options } : { videoId, task }),
  deleteQuizSet: (videoId: string, setId: string): Promise<void> =>
    invoke("cmd_delete_quiz_set", { videoId, setId }),
  /** 改错 / 简答题判分；`photo` 是拍的手写解答（data URL），交了照片时 `answer` 可以为空。 */
  gradeQuizAnswer: (videoId: string, question: QuizQuestion, answer: string, photo?: string): Promise<QuizGrade> =>
    invoke("cmd_grade_quiz_answer", photo ? { videoId, question, answer, photo } : { videoId, question, answer }),
  /** 这个视频所在课程的出题要求（同课程共用）。 */
  getQuizCourseRules: (videoId: string): Promise<string> =>
    invoke("cmd_get_quiz_course_rules", { videoId }),
  setQuizCourseRules: (videoId: string, rules: string): Promise<void> =>
    invoke("cmd_set_quiz_course_rules", { videoId, rules }),
  getChapters: (videoId: string): Promise<Chapter[]> =>
    invoke("cmd_get_chapters", { videoId }),
  getNotes: (videoId: string): Promise<string | null> =>
    invoke("cmd_get_notes", { videoId }),
  /** 这门课里哪些笔记用 [[ ]] 链到了这一讲 / 这个知识点。 */
  noteBacklinks: (courseId: string, kind: "video" | "concept", targetId: string): Promise<NoteBacklink[]> =>
    invoke("cmd_note_backlinks", { courseId, kind, targetId }),
  getSummary: (videoId: string): Promise<string | null> =>
    invoke("cmd_get_summary", { videoId }),
  saveNotes: (videoId: string, contentJson: string): Promise<void> =>
    invoke("cmd_save_notes", { videoId, contentJson }),
  /** 笔记页边的铅笔批注。 */
  noteAnnotations: (videoId: string): Promise<NoteAnnotation[]> =>
    invoke("cmd_note_annotations", { videoId }),
  /** 让 AI 读一遍当前笔记写批注（替换这个视频原来的批注）。 */
  annotateNotes: (videoId: string, contentMarkdown: string): Promise<NoteAnnotation[]> =>
    invoke("cmd_annotate_notes", { videoId, contentMarkdown }),
  /** 暂停即板书：AI 读停点前后的字幕写 2–4 行板书（只读，不写库）。 */
  boardNote: (videoId: string, atMs: number): Promise<BoardNote> =>
    invoke("cmd_board_note", { videoId, atMs }),
  /** 暂停时听老师和两个同学就这一段讨论几句（只读，不写库）。 */
  boardDiscussion: (videoId: string, atMs: number): Promise<BoardDiscussion> =>
    invoke("cmd_board_discussion", { videoId, atMs }),
  eraseNoteAnnotation: (videoId: string, id: string): Promise<void> =>
    invoke("cmd_erase_note_annotation", { videoId, id }),
  // 笔记的历史版本（本机留底 + 每日启动快照），新的在前；只读，恢复由前端装回编辑器。
  noteVersions: (videoId: string): Promise<NoteVersion[]> =>
    invoke("cmd_list_note_versions", { videoId }),
  // 笔记图片：笔记里只存 src = "note-image:<id>" 的引用，图片本身单独存、单独同步。
  saveNoteImage: (
    videoId: string,
    image: { mime: string; dataBase64: string; width?: number; height?: number },
  ): Promise<SavedNoteImage> =>
    invoke("cmd_save_note_image", { videoId, ...image }),
  /** 下载从网页粘进笔记的图（原始字节；只收公网 http(s) 地址，前端再压缩存库）。 */
  fetchRemoteImage: (url: string): Promise<ArrayBuffer> => invoke("cmd_fetch_remote_image", { url }),
  // 原始二进制（后端 ipc::Response），不是 JSON 数字数组。
  readNoteImage: (id: string): Promise<ArrayBuffer> => invoke("cmd_read_note_image", { id }),
  getQuiz: (videoId: string): Promise<string | null> =>
    invoke("cmd_get_quiz", { videoId }),
  getMindmap: (videoId: string): Promise<string | null> =>
    invoke("cmd_get_mindmap", { videoId }),
  /** 保存手动改过的脑图（Markmap Markdown）。 */
  saveMindmap: (videoId: string, markmapMd: string): Promise<void> =>
    invoke("cmd_save_mindmap", { videoId, markmapMd }),
  /** 设置里可改的 AI 任务提示词：任务 id + 内置默认文案。 */
  promptTemplates: (): Promise<AiPromptTemplate[]> => invoke("cmd_ai_prompt_templates"),
  /** 精华压缩版的段落；还没生成过时为 null。 */
  getHighlights: (videoId: string): Promise<HighlightSegment[] | null> =>
    invoke("cmd_get_highlights", { videoId }),
  ragQuery: (
    videoId: string,
    query: string,
    history: ChatMessage[] = [],
  ): Promise<RagAnswer> => invoke("cmd_rag_query", { videoId, query, history }),
  // scope ∈ {video, course, all}：course/all 跨视频检索问答，答案带来源引用（citations 事件）。
  ragQueryStream: async (
    videoId: string,
    scope: "video" | "course" | "all",
    query: string,
    history: ChatMessage[],
    requestId: string,
    onEvent: (e: AskEvent) => void,
  ): Promise<RagAnswer> => {
    // 命令会立刻返回、把流式活儿丢后台跑，事件（含最终 done / error）走全局事件实时到达。
    // 先注册监听再 invoke（避免漏掉早到的事件）；答案从 done 事件拿，不再靠命令返回值。
    let resolveAnswer!: (a: RagAnswer) => void;
    let rejectAnswer!: (e: unknown) => void;
    // 课程级问答的来源引用先于 done 事件到达，暂存后随最终答案一起交回。
    let citations: Citation[] = [];
    const answer = new Promise<RagAnswer>((res, rej) => {
      resolveAnswer = res;
      rejectAnswer = rej;
    });
    const unlisten = await listen<AskEvent>(`ask-stream:${requestId}`, (evt) => {
      const e = evt.payload;
      if (e.type === "citations") {
        citations = e.citations;
        onEvent(e); // 同时转发给调用方，可在流式期间就展示出处
      } else if (e.type === "done") resolveAnswer({ answer: e.answer, citations });
      else if (e.type === "error") rejectAnswer(new Error(e.message));
      else onEvent(e);
    });
    try {
      // 命令本身只在「配置错误（未配 Profile 等）」时才 reject。
      await invoke("cmd_rag_query_stream", { videoId, scope, query, history, requestId });
      return await answer;
    } catch (err) {
      rejectAnswer(err);
      throw err;
    } finally {
      unlisten();
    }
  },
  cancelRagQuery: (requestId: string): Promise<void> =>
    invoke("cmd_cancel_rag_query", { requestId }),
  // scope ∈ {video, course, all}：course/all 跨视频，引用带来源视频。
  searchTranscript: (
    videoId: string,
    scope: "video" | "course" | "all",
    query: string,
  ): Promise<TranscriptSearch> =>
    invoke("cmd_search_transcript", { videoId, scope, query }),
};

export const slides = {
  // threshold 为单块亮度差门槛；null/省略表示让后端按画面噪声自估。
  // 给了 requestId 才有进度事件与可取消；不给就是一发到底（老行为）。
  extract: async (
    videoId: string,
    threshold?: number | null,
    requestId?: string,
    onProgress?: (progress: SlidesProgress) => void,
  ): Promise<number> => {
    if (!requestId) return invoke("cmd_extract_slides", { videoId, threshold });
    // 先注册监听再 invoke，避免漏掉早到的事件。
    const unlisten = await listen<SlidesExtractEvent>(
      `slides-extract:${requestId}`,
      (evt) => {
        if (evt.payload.type === "progress") onProgress?.(evt.payload);
      },
    );
    try {
      return await invoke<number>("cmd_extract_slides", { videoId, threshold, requestId });
    } finally {
      unlisten();
    }
  },
  // 取消进行中的提取：采样会杀掉 ffmpeg、截图会在下一页前停下，库里的旧课件页不动。
  cancelExtract: (requestId: string): Promise<void> =>
    invoke("cmd_cancel_slides_extract", { requestId }),
  // 识别课件页上的文字。已认过的页跳过（force 为真时全部重认）。
  ocr: async (
    videoId: string,
    requestId?: string,
    force?: boolean,
    onProgress?: (progress: SlidesOcrProgress) => void,
  ): Promise<SlidesOcrOutcome> => {
    if (!requestId) return invoke("cmd_ocr_slides", { videoId, force });
    // 先注册监听再 invoke，避免漏掉早到的事件。
    const unlisten = await listen<SlidesOcrEvent>(`slides-ocr:${requestId}`, (evt) => {
      if (evt.payload.type === "progress") onProgress?.(evt.payload);
    });
    try {
      return await invoke<SlidesOcrOutcome>("cmd_ocr_slides", { videoId, requestId, force });
    } finally {
      unlisten();
    }
  },
  // 取消进行中的识别：已认出文字的页留在库里，下次接着认。
  cancelOcr: (requestId: string): Promise<void> =>
    invoke("cmd_cancel_slides_ocr", { requestId }),
  /**
   * 给这一讲导入一份 PPT（.pptx）：读出每页文字和演讲者备注，和已认过字的课件页对上，
   * 对上的页文字换成 PPT 原文。文件走原始二进制请求体（PPT 常有几十 MB），
   * 视频 id 和文件名放请求头。
   */
  importPptx: async (videoId: string, file: File): Promise<SlideDeckStatus> => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return invoke("cmd_import_pptx", bytes, {
      headers: {
        "x-video-id": encodeURIComponent(videoId),
        "x-file-name": encodeURIComponent(file.name),
      },
    });
  },
  /** 这一讲导入的 PPT 现在对上了几页；没导入过是 null。 */
  deckStatus: (videoId: string): Promise<SlideDeckStatus | null> =>
    invoke("cmd_slide_deck_status", { videoId }),
  /** 去掉导入的 PPT：换成 PPT 原文的课件页回到「没认过」。 */
  removeDeck: (videoId: string): Promise<void> =>
    invoke("cmd_remove_slide_deck", { videoId }),
  /** 公式页交给大模型重认：开没开、用哪个模型、它能不能看图。 */
  formulaStatus: (): Promise<SlideFormulaStatus> => invoke("cmd_slide_formula_status"),
  list: (videoId: string): Promise<Slide[]> =>
    invoke("cmd_get_slides", { videoId }),
  capture: (videoId: string, atMs: number): Promise<Screenshot> =>
    invoke("cmd_capture_frame", { videoId, atMs }),
  // 截一帧给笔记用：原始二进制，不登记到「我的截图」。
  captureImage: (videoId: string, atMs: number): Promise<ArrayBuffer> =>
    invoke("cmd_capture_frame_image", { videoId, atMs }),
  screenshots: (videoId: string): Promise<Screenshot[]> =>
    invoke("cmd_get_screenshots", { videoId }),
  // 原始二进制（后端 ipc::Response），不是 JSON 数字数组。
  image: (videoId: string, imagePath: string): Promise<ArrayBuffer> =>
    invoke("cmd_read_slide_image", { videoId, imagePath }),
  /** 补齐同步过来、图还不在这台设备上的课件图（进度见 `slide-images:progress` 事件）。 */
  ensureImages: (videoId: string): Promise<SlideImages> => invoke("cmd_ensure_slide_images", { videoId }),
};

/** 课件手写批注：一页课件一份笔画，锚在视频的某一刻。 */
export const slideInk = {
  list: (videoId: string): Promise<SlideInkPage[]> => invoke("cmd_list_slide_ink", { videoId }),
  /** 写过字的那些时刻（毫秒，升序），不带笔画：进度条记号用。 */
  marks: (videoId: string): Promise<number[]> => invoke("cmd_slide_ink_marks", { videoId }),
  /** 只交这一页多了哪几笔、擦了哪几笔，后端接在库里那份上。 */
  save: (change: SlideInkChange): Promise<void> => invoke("cmd_save_slide_ink", { change }),
  /** 手写转文字：`image` 是只画了笔迹的白底图（data URL）；公式写成 `$…$`。 */
  readHandwriting: (videoId: string, atMs: number, image: string): Promise<string> =>
    invoke("cmd_read_handwriting", { videoId, atMs, image }),
};

export const clips = {
  list: (videoId: string): Promise<Clip[]> =>
    invoke("cmd_list_clips", { videoId }),
  add: (
    videoId: string,
    startMs: number,
    endMs: number,
    note: string,
  ): Promise<Clip> =>
    invoke("cmd_add_clip", { videoId, startMs, endMs, note }),
  update: (
    id: number,
    startMs: number,
    endMs: number,
    note: string,
  ): Promise<void> =>
    invoke("cmd_update_clip", { id, startMs, endMs, note }),
  delete: (id: number): Promise<void> => invoke("cmd_delete_clip", { id }),
};

export const exporting = {
  /**
   * 字幕（srt / vtt）或文稿（md：按章节分节、每段带时间；txt：纯正文）。
   * 给了 `lang` 导出双语：每句（文稿每段）原文下面接这种语言的译文。
   */
  subtitles: (
    videoId: string,
    format: "srt" | "vtt" | "md" | "txt",
    lang?: string,
  ): Promise<string> => invoke("cmd_export_subtitles", { videoId, format, lang: lang ?? null }),
  notes: (videoId: string, contentMarkdown?: string): Promise<string> =>
    invoke("cmd_export_notes", { videoId, contentMarkdown }),
  /** 笔记讲义：A4 打印页，留装订线、打孔。`open` 时桌面端用浏览器打开并弹出打印框。 */
  notesPrint: (videoId: string, contentHtml: string, open: boolean): Promise<string> =>
    invoke("cmd_export_notes_print", { videoId, contentHtml, open }),
  /**
   * 笔记 Word（.docx），以讲名命名。`doc` 先过 `lib/noteDocx`（公式换成 Word 的写法）；
   * 有脑图时把画好的图一起给，单独占最后一页。
   */
  notesDocx: (
    videoId: string,
    doc: JSONContent,
    mindmap: { heading: string; pngBase64: string; scale: number } | null,
  ): Promise<string> => invoke("cmd_export_notes_docx", { videoId, doc, mindmap }),
  quiz: (videoId: string): Promise<string> =>
    invoke("cmd_export_quiz", { videoId }),
  /**
   * Anki 牌组（.apkg）：复习卡 + 还没生成卡的练习题，填空卡转成 Anki 填空题，卡背带出处和课件图。
   * `dest` 是桌面端存储对话框选的路径；不给时（手机）写进应用数据目录，再交给系统分享。
   */
  ankiDeck: (scope: "course" | "video", id: string, dest?: string): Promise<string> =>
    invoke("cmd_export_anki_deck", { scope, id, dest: dest ?? null }),
  /** 日历文件（.ics）：`dest` 是桌面端存储对话框选的路径；不给时（手机）写进应用目录再交给系统分享。 */
  calendar: (content: string, fileName: string, dest?: string): Promise<string> =>
    invoke("cmd_save_calendar_file", { content, fileName, dest: dest ?? null }),
  mindmap: (videoId: string): Promise<string> =>
    invoke("cmd_export_mindmap", { videoId }),
  /**
   * 讲义 HTML：每页课件配讲解要点。`open` 时桌面端导出后直接用浏览器打开（自动弹打印框）。
   * `ink` 是要带上的手写批注，空的就只有课件。
   */
  handout: (
    videoId: string,
    options: { useAi: boolean; english: boolean; open: boolean; ink: HandoutInk[] },
  ): Promise<string> => invoke("cmd_export_handout", { videoId, ...options }),
  /** 保存前端画好的分享图（PNG base64）。videoId 为 null 时存进通用分享目录（学习周报）。 */
  shareImage: (
    videoId: string | null,
    fileName: string,
    pngBase64: string,
    open: boolean,
  ): Promise<string> =>
    invoke("cmd_save_share_image", { videoId, fileName, pngBase64, open }),
};

export const danmaku = {
  // 库里没有且是在线 B 站视频时，后端会先在线抓一次并缓存（尽力而为）。
  list: (videoId: string): Promise<DanmakuEntry[]> =>
    invoke("cmd_get_danmaku", { videoId }),
  comments: (videoId: string): Promise<CommentSection> =>
    invoke("cmd_get_comments", { videoId }),
};
