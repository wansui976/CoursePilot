/** 学习闭环：间隔复习、学习统计与课程知识点。 */
import { invoke } from "./invoke";
import { toAppError } from "./error";
import { listen } from "@tauri-apps/api/event";
import type { ForecastDay } from "../studyCalendar";
import type {
  AskEvent,
  ChatMessage,
  FeynmanAttempt,
  FeynmanTopic,
  TeachPlan,
  TeachReply,
  TeachTurn,
} from "../types";
import type {
  DueCard,
  ConceptDue,
  WeakConcept,
  DayTotal,
  VideoProgress,
  CourseTotal,
  ContinueRow,
  CourseConcept,
  AnalyzeProgress,
  AnalyzeEvent,
  CourseKnowledge,
  ReviewBook,
  ReviewEvent,
  ReviewOutcome,
  ReviewProgress,
  ReviewPodcast,
  CardMark,
  CardHistory,
  MistakeCard,
  MistakeVariant,
  VariantAnswered,
  ConceptMastery,
  QuizConfidence,
  QuizAnswerRecorded,
  CalibrationRow,
  MockExamPaper,
  MockExamAnswer,
  MockExamResult,
  MockExamSummary,
  QuizImportPreview,
  CardImportPreview,
  ManualImportResult,
  SrsParamsInfo,
  SrsOptimizeOutcome,
  SyllabusBrief,
  SyllabusItem,
  SyllabusPreview,
  SyllabusView,
} from "./types";

export const srs = {
  /**
   * 接下来每天要复习几张卡（导出日历用）。`boundaries` 是本地每天零点（n + 1 个），
   * 回 n 天；第一天连过期的也算上。
   */
  reviewForecast: (boundaries: number[]): Promise<ForecastDay[]> =>
    invoke("cmd_review_forecast", { boundaries }),
  // 从出题结果生成/更新复习卡，返回卡片数。
  generate: (videoId: string): Promise<number> =>
    invoke("cmd_generate_cards", { videoId }),
  // 只整理实际归属于该知识点的测验卡；同视频的其他题不会被生成或更新。
  generateForConcept: (courseId: string, conceptId: string): Promise<number> =>
    invoke("cmd_generate_cards_for_concept", { courseId, conceptId }),
  // 手动新建一张卡（如文稿挖空 cloze），立即到期。返回卡 id。
  addCard: (
    videoId: string,
    kind: string,
    front: string,
    back: string,
    sourceMs: number | null,
  ): Promise<string> =>
    invoke("cmd_add_card", { videoId, kind, front, back, sourceMs }),
  // 手动导入习题：先看能导几题、哪几行导不了，再导成这一讲题库里新的一套。
  previewQuizImport: (videoId: string, text: string): Promise<QuizImportPreview> =>
    invoke("cmd_preview_quiz_import", { videoId, text }),
  importQuiz: (videoId: string, text: string): Promise<ManualImportResult> =>
    invoke("cmd_import_quiz", { videoId, text }),
  // 手动导入复习卡（问题::答案、问：/答：、Anki 纯文本），挂在这一讲下，立即到期。
  previewCardImport: (text: string): Promise<CardImportPreview> =>
    invoke("cmd_preview_card_import", { text }),
  importCards: (videoId: string, text: string): Promise<ManualImportResult> =>
    invoke("cmd_import_cards", { videoId, text }),
  // 到期待复习卡（跨课程）。
  due: (limit: number): Promise<DueCard[]> => invoke("cmd_due_cards", { limit }),
  // 卡片盒五格的卡数：今天 / 明天 / 一周内 / 一个月内 / 更久（按下次到期离现在多远）。
  cardBox: (): Promise<number[]> => invoke("cmd_card_box"),
  // 今日待复习张数。
  countDue: (): Promise<number> => invoke("cmd_count_due"),
  // 复习排期的 FSRS-6 参数：现在用的是不是自己训练的、攒了多少条可训练的记录。
  paramsInfo: (): Promise<SrsParamsInfo> => invoke("cmd_srs_params_info"),
  // 按自己的复习记录训练参数；比现在准才换上，换上后所有卡重排。
  optimize: (): Promise<SrsOptimizeOutcome> => invoke("cmd_srs_optimize"),
  // 恢复默认参数，所有卡重排。
  resetParams: (): Promise<void> => invoke("cmd_srs_reset_params"),
  // 复习评分：1=重来 2=困难 3=良好 4=容易。
  review: (cardId: string, rating: number): Promise<void> =>
    invoke("cmd_review_card", { cardId, rating }),
  // 某课程每个概念的待复习卡数（现算，供概念面板显示「复习 N」）。
  conceptDueCounts: (courseId: string): Promise<ConceptDue[]> =>
    invoke("cmd_concept_due_counts", { courseId }),
  // 某课程某概念下的到期卡（供按概念复习）。
  dueByConcept: (courseId: string, conceptId: string): Promise<DueCard[]> =>
    invoke("cmd_due_cards_by_concept", { courseId, conceptId }),
  // 全局薄弱主题（差评率高的概念在前），供仪表盘推送。
  weakConcepts: (): Promise<WeakConcept[]> => invoke("cmd_weak_concepts"),
  // 每门课的到期待复习卡数 [course_id, due]（供课程卡「待复习」徽章）。
  dueByCourse: (): Promise<[string, number][]> => invoke("cmd_due_by_course"),
  // 这一讲里有出处时间的卡（进度条上的标记）。
  cardMarks: (videoId: string): Promise<CardMark[]> => invoke("cmd_card_marks", { videoId }),
  // 一张卡的复习记录（记忆曲线）。
  cardHistory: (cardId: string): Promise<CardHistory> => invoke("cmd_card_history", { cardId }),
  // 错题本：答错过、还没连对三次（或者连对了、还差一道变式）的卡；不传课程就是全部。
  mistakes: (courseId: string | null): Promise<MistakeCard[]> =>
    invoke("cmd_mistake_cards", { courseId }),
  // 复习错题本里的一张卡（可提前复习，走同一套 FSRS）。
  reviewMistake: (cardId: string, rating: number): Promise<void> =>
    invoke("cmd_review_mistake", { cardId, rating }),
  // 每个知识点现在还记得多少（收集册里卡片的亮度）。
  conceptMastery: (courseId: string): Promise<ConceptMastery[]> =>
    invoke("cmd_concept_mastery", { courseId }),
  // 记一次练习作答：答错、对一部分、猜对的题收进错题本。
  recordQuizAnswer: (
    videoId: string,
    stem: string,
    outcome: "correct" | "partial" | "wrong",
    confidence: QuizConfidence | null,
    answer: string | null,
  ): Promise<QuizAnswerRecorded> =>
    invoke("cmd_record_quiz_answer", { videoId, stem, outcome, confidence, answer }),
  // 错题变式：连对了两次的错题再对一次之后要接着做的同类题。不需要、出不了都是 null；
  // 现出一道要等模型十秒上下。
  prepareVariant: (cardId: string): Promise<MistakeVariant | null> =>
    invoke("cmd_prepare_variant", { cardId }),
  // 错题本里点的「来一道变式」：连对几次都行。null 是这道错题今天已经出够了。
  requestVariant: (cardId: string): Promise<MistakeVariant | null> =>
    invoke("cmd_request_variant", { cardId }),
  // 记下变式做得怎么样；won 是原题离开了错题本。
  answerVariant: (
    variantId: string,
    outcome: "correct" | "partial" | "wrong",
    confidence: QuizConfidence | null,
    answer: string | null,
  ): Promise<VariantAnswered> =>
    invoke("cmd_answer_variant", { variantId, outcome, confidence, answer }),
  // 每档把握下答对了几成；不传课程就是全部。
  quizCalibration: (courseId: string | null): Promise<CalibrationRow[]> =>
    invoke("cmd_quiz_calibration", { courseId }),
};

/** 模拟考：抽卷、交卷、历次成绩。 */
export const mockExam = {
  // size 只能是 10 / 20 / 30；题不够时全收。给了考试就按它的考纲抽，only 是只抽考纲里的。
  // fresh 是照没赢回来的错题出几道新题，要请模型、得等。
  // 考几门课就几门课一起抽；成绩只和考同样几门课的比。
  draw: (
    courseIds: string[],
    size: number,
    syllabus: { examPlanId: string; only: boolean } | null = null,
    fresh = false,
  ): Promise<MockExamPaper> =>
    invoke("cmd_draw_mock_exam", {
      courseIds,
      size,
      syllabus: syllabus && { exam_plan_id: syllabus.examPlanId, only: syllabus.only },
      fresh,
    }),
  /** 现在能照几道错题出新题。 */
  freshCount: (courseIds: string[]): Promise<number> =>
    invoke("cmd_mock_exam_fresh_count", { courseIds }),
  submit: (
    courseIds: string[],
    name: string | null,
    startedAt: number,
    timeLimitMs: number,
    answers: MockExamAnswer[],
  ): Promise<MockExamResult> =>
    invoke("cmd_submit_mock_exam", { courseIds, name, startedAt, timeLimitMs, answers }),
  history: (courseIds: string[]): Promise<MockExamSummary[]> =>
    invoke("cmd_mock_exam_history", { courseIds }),
};

export const stats = {
  // 记一段实际观看毫秒（<=0 后端忽略）。
  logWatch: (videoId: string, watchedMs: number): Promise<void> =>
    invoke("cmd_log_watch", { videoId, watchedMs }),
  // [fromTs,toTs] 内按本地日聚合的观看毫秒（升序）。
  dailyTotals: (fromTs: number, toTs: number): Promise<DayTotal[]> =>
    invoke("cmd_daily_totals", { fromTs, toTs }),
  // 每门课累计观看时长与最近学习时刻。
  courseTotals: (): Promise<CourseTotal[]> => invoke("cmd_course_totals"),
  // 每门课上次看到的视频（按最近学习倒序），供仪表盘一键续播。
  continueLearning: (): Promise<ContinueRow[]> => invoke("cmd_continue_learning"),
  // 所有未删除视频的 [course_id, video_id]（课程完成度的分母）。
  courseVideoIds: (): Promise<[string, string][]> => invoke("cmd_course_video_ids"),
  // 下一批复习到期的时刻（毫秒），没有排期中的卡则为 null。
  nextDueAt: (): Promise<number | null> => invoke("cmd_next_due_at"),
  // 落库一个视频的播放进度（完成度以库里这份为准，本地记录只是热路径缓存）。
  saveVideoProgress: (
    videoId: string,
    positionMs: number,
    durationMs: number | null,
  ): Promise<void> => invoke("cmd_save_video_progress", { videoId, positionMs, durationMs }),
  // 所有未删除视频的播放进度。
  videoProgress: (): Promise<VideoProgress[]> => invoke("cmd_video_progress"),
};

export const concepts = {
  // 分析本课程概念（会调多次 LLM，耗时）。命令立即返回、活儿丢后台跑，逐视频进度经
  // `concept-analyze:<requestId>` 事件实时到达；最终入库概念数从 done 事件取回。
  analyze: async (
    courseId: string,
    requestId: string,
    onProgress: (progress: AnalyzeProgress) => void,
  ): Promise<number> => {
    let resolveCount!: (count: number) => void;
    let rejectCount!: (error: unknown) => void;
    const count = new Promise<number>((res, rej) => {
      resolveCount = res;
      rejectCount = rej;
    });
    // 先注册监听再 invoke，避免漏掉早到的事件。
    const unlisten = await listen<AnalyzeEvent>(`concept-analyze:${requestId}`, (evt) => {
      const e = evt.payload;
      if (e.type === "progress") onProgress(e);
      else if (e.type === "done") resolveCount(e.count);
      else if (e.type === "error") rejectCount(toAppError(e));
    });
    try {
      // 命令本身只在「配置错误（未配 Profile 等）」时才 reject。
      await invoke("cmd_analyze_course_concepts", { courseId, requestId });
      return await count;
    } catch (err) {
      rejectCount(err);
      throw err;
    } finally {
      unlisten();
    }
  },
  // 取消进行中的分析：分析循环会在下个视频/片段前停下且不写库。
  cancelAnalyze: (requestId: string): Promise<void> =>
    invoke("cmd_cancel_course_analysis", { requestId }),
  // 列出本课程已抽取的概念（未分析则空表）。
  list: (courseId: string): Promise<CourseConcept[]> =>
    invoke("cmd_list_course_concepts", { courseId }),
  // 课程知识页完整载荷；旧概念数据会由后端兼容为单一分组。
  get: (courseId: string): Promise<CourseKnowledge> =>
    invoke("cmd_get_course_knowledge", { courseId }),
  // 仅基于已有概念生成课程总览与主题，不重新扫描全课字幕。
  summarize: (courseId: string): Promise<void> =>
    invoke("cmd_generate_course_knowledge", { courseId }),
  // 重新排这门课的知识点先修关系，返回留下几条。
  rankPrerequisites: (courseId: string): Promise<number> =>
    invoke("cmd_rank_prerequisites", { courseId }),
  // 以整门课程的总览+知识点为背景的流式问答。命令立即返回、活儿丢后台跑，token 与最终
  // 结果都走 `course-chat:<requestId>` 事件到达；先注册监听再 invoke，避免漏早到的事件。
  chat: async (
    courseId: string,
    query: string,
    history: ChatMessage[],
    requestId: string,
    onEvent: (e: AskEvent) => void,
  ): Promise<string> => {
    let resolveAnswer!: (a: string) => void;
    let rejectAnswer!: (e: unknown) => void;
    const answer = new Promise<string>((res, rej) => {
      resolveAnswer = res;
      rejectAnswer = rej;
    });
    const unlisten = await listen<AskEvent>(`course-chat:${requestId}`, (evt) => {
      const e = evt.payload;
      if (e.type === "done") resolveAnswer(e.answer);
      else if (e.type === "error") rejectAnswer(new Error(e.message));
      else onEvent(e);
    });
    try {
      // 命令本身只在「配置错误（未配 Profile 等）」时才 reject。
      await invoke("cmd_course_knowledge_chat_stream", { courseId, query, history, requestId });
      return await answer;
    } catch (err) {
      rejectAnswer(err);
      throw err;
    } finally {
      unlisten();
    }
  },
  // 停止进行中的课程问答：登记表全局按 requestId 共用，复用 rag 的取消命令即可。
  cancelChat: (requestId: string): Promise<void> =>
    invoke("cmd_cancel_rag_query", { requestId }),
};

/** 费曼复述：录音转文字、评估一次复述、取历次复述、哪些话题已经能讲清。 */
/** 课程复习资料：整门课的笔记按知识逻辑重排成分章的复习资料。 */
/** 一场考试（考试倒数、课桌小黑板），考一门课或几门课。存在库里，多设备同步。 */
export interface ExamPlan {
  id: string;
  /** 至少一门，先选的在前。可能有本机还没有的课（没同步过来，或在回收站里）。 */
  courseIds: string[];
  /** 「期中考试」「期末考试」……用户自己起的名字。 */
  name: string;
  /** 本地日期 YYYY-MM-DD。 */
  date: string;
}

export const examPlans = {
  /** 按日期先后排好。 */
  list: (): Promise<ExamPlan[]> => invoke("cmd_exam_plans"),
  /** id 不给是新建。名字空、日期不对时后端报错，错误是给人看的一句话。 */
  save: (plan: { id?: string | null; courseIds: string[]; name: string; date: string }): Promise<ExamPlan> =>
    invoke("cmd_save_exam_plan", { id: plan.id ?? null, courseIds: plan.courseIds, name: plan.name, date: plan.date }),
  remove: (id: string): Promise<void> => invoke("cmd_delete_exam_plan", { id }),
};

/** 考纲对照：一场考试一份考纲，对到它考的几门课的知识点上。跟着考试同步、跟着考试删。 */
export const syllabus = {
  /** 哪几场考试有考纲。 */
  briefs: (): Promise<SyllabusBrief[]> => invoke("cmd_syllabus_briefs"),
  /** 没导入过是 null。 */
  get: (examPlanId: string): Promise<SyllabusView | null> => invoke("cmd_syllabus", { examPlanId }),
  /** 拆成一条一条，全在本机。 */
  preview: (text: string): Promise<SyllabusPreview> => invoke("cmd_preview_syllabus", { text }),
  /** 读 Word 考纲的文字，标题写成 `#`。 */
  docxText: async (file: Blob): Promise<string> =>
    invoke("cmd_syllabus_docx_text", new Uint8Array(await file.arrayBuffer())),
  /** 字没变的条目，原来对好的结果留着。 */
  save: (examPlanId: string, source: string, items: SyllabusItem[]): Promise<void> =>
    invoke("cmd_save_syllabus", { examPlanId, source, items }),
  remove: (examPlanId: string): Promise<void> => invoke("cmd_delete_syllabus", { examPlanId }),
  /** 自己改一条对上了哪些知识点，之后重新对照不动它；conceptIds 给 null 是恢复自动对照。 */
  setMatch: (
    examPlanId: string,
    itemId: string,
    conceptIds: string[] | null,
    partial = false,
  ): Promise<void> => invoke("cmd_set_syllabus_match", { examPlanId, itemId, conceptIds, partial }),
  /** 对照（要请模型，几十秒）。离开页面也接着跑，进度走 {@link onProgress}。 */
  map: (examPlanId: string): Promise<void> => invoke("cmd_map_syllabus", { examPlanId }),
  cancelMap: (examPlanId: string): Promise<void> => invoke("cmd_cancel_map_syllabus", { examPlanId }),
  onProgress: (
    examPlanId: string,
    onProgress: (progress: { done: number; total: number }) => void,
  ): Promise<() => void> =>
    listen<{ done: number; total: number }>(`syllabus-map:${examPlanId}`, (event) =>
      onProgress(event.payload),
    ),
};

export const reviewBook = {
  get: (courseId: string): Promise<ReviewBook> => invoke("cmd_get_review_book", { courseId }),
  /** 后台是否还在生成这门课的复习资料（离开页面再回来时接上进度）。 */
  running: (courseId: string): Promise<boolean> => invoke("cmd_review_book_running", { courseId }),
  /**
   * 生成或更新。命令立即返回，进度与结果走 `review-book:<courseId>` 事件；这里等到结束才 resolve。
   * `rewrite` 指定某章（从 0 起）时那章无论有没有变化都重写。
   */
  generate: async (
    courseId: string,
    rewrite: number | null,
    onProgress: (progress: ReviewProgress) => void,
  ): Promise<ReviewOutcome> => {
    let resolveOutcome!: (outcome: ReviewOutcome) => void;
    let rejectOutcome!: (error: unknown) => void;
    const outcome = new Promise<ReviewOutcome>((res, rej) => {
      resolveOutcome = res;
      rejectOutcome = rej;
    });
    // 先注册监听再 invoke，避免漏掉早到的事件。
    const unlisten = await listen<ReviewEvent>(`review-book:${courseId}`, (evt) => {
      const e = evt.payload;
      if (e.type === "progress") onProgress(e.progress);
      else if (e.type === "done") resolveOutcome(e.outcome);
      else rejectOutcome(new Error(e.message));
    });
    try {
      await invoke("cmd_generate_review_book", { courseId, rewrite });
      return await outcome;
    } catch (err) {
      rejectOutcome(err);
      throw err;
    } finally {
      unlisten();
    }
  },
  cancel: (courseId: string): Promise<void> => invoke("cmd_cancel_review_book", { courseId }),
  /**
   * 复习播客：第 `chapterIdx` 章（从 0 起）的两人对谈稿。有和当前正文对得上的旧稿直接给，
   * 没有或 `regenerate` 时请模型写一份。
   */
  podcast: (courseId: string, chapterIdx: number, regenerate = false): Promise<ReviewPodcast> =>
    invoke("cmd_review_podcast", { courseId, chapterIdx, regenerate }),
};

export const feynman = {
  transcribe: (audio: string): Promise<string> => invoke("cmd_transcribe_clip", { audio }),
  evaluate: (topic: FeynmanTopic, explanation: string): Promise<FeynmanAttempt> =>
    invoke("cmd_feynman_evaluate", { topic, explanation }),
  /** 讲给同学听的那一场：判分只看里面「我」说的话。 */
  evaluateLesson: (topic: FeynmanTopic, turns: TeachTurn[]): Promise<FeynmanAttempt> =>
    invoke("cmd_feynman_evaluate", { topic, explanation: "", turns }),
  /** 同学的下一句。`plan` 为 null 是开场；`restate` 请它把听到的复述一遍。 */
  teachTurn: (
    topic: FeynmanTopic,
    plan: TeachPlan | null,
    turns: TeachTurn[],
    restate: boolean,
  ): Promise<TeachReply> => invoke("cmd_teach_turn", { topic, plan, turns, restate }),
  /** 能让同学考几道（最多两道）。 */
  examReady: (topic: FeynmanTopic): Promise<number> => invoke("cmd_teach_exam_ready", { topic }),
  /** 让同学拿听来的去做题，回带着答卷的那次复述。 */
  exam: (topic: FeynmanTopic, attemptId: string): Promise<FeynmanAttempt> =>
    invoke("cmd_teach_exam", { topic, attemptId }),
  attempts: (topicKey: string): Promise<FeynmanAttempt[]> =>
    invoke("cmd_feynman_attempts", { topicKey }),
  mastered: (topicKeys: string[]): Promise<string[]> =>
    invoke("cmd_feynman_mastered", { topicKeys }),
  /** [已能讲清, 知识点总数]：学习仪表盘汇总用。 */
  masterySummary: (): Promise<[number, number]> => invoke("cmd_feynman_mastery_summary"),
};

/** 与后端 FeynmanTopic::key 一致：同一话题的多次复述按它归在一起。 */
export function feynmanTopicKey(topic: FeynmanTopic): string {
  switch (topic.kind) {
    case "concept":
      return `concept:${topic.concept_id}`;
    case "range":
      return `range:${topic.video_id}:${topic.start_ms}`;
    case "passage":
      return `passage:${topic.video_id}:${Math.floor(topic.start_ms / 30_000)}`;
  }
}
