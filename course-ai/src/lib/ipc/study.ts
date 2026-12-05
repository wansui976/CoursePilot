/** 学习闭环：间隔复习、学习统计与课程知识点。 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  AskEvent,
  ChatMessage,
  FeynmanAttempt,
  FeynmanTopic,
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
  CardMark,
  CardHistory,
  MistakeCard,
  ConceptMastery,
  ExamAnswers,
  ExamAttempt,
  ExamCreateEvent,
  ExamGradeEvent,
  ExamGradeProgress,
  ExamHistoryPoint,
  ExamPreview,
  ExamRecord,
  ExamReport,
  ExamSpec,
  ExamSummary,
} from "./types";

export const srs = {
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
  // 到期待复习卡（跨课程）。
  due: (limit: number): Promise<DueCard[]> => invoke("cmd_due_cards", { limit }),
  // 卡片盒五格的卡数：今天 / 明天 / 一周内 / 一个月内 / 更久（按下次到期离现在多远）。
  cardBox: (): Promise<number[]> => invoke("cmd_card_box"),
  // 今日待复习张数。
  countDue: (): Promise<number> => invoke("cmd_count_due"),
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
  // 错题本：答错过、还没连对三次的卡；不传课程就是全部。
  mistakes: (courseId: string | null): Promise<MistakeCard[]> =>
    invoke("cmd_mistake_cards", { courseId }),
  // 复习错题本里的一张卡（可提前复习，走同一套 FSRS）。
  reviewMistake: (cardId: string, rating: number): Promise<void> =>
    invoke("cmd_review_mistake", { cardId, rating }),
  // 每个知识点现在还记得多少（收集册里卡片的亮度）。
  conceptMastery: (courseId: string): Promise<ConceptMastery[]> =>
    invoke("cmd_concept_mastery", { courseId }),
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
      else if (e.type === "error") rejectCount(new Error(e.message));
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
};

export const feynman = {
  transcribe: (audio: string): Promise<string> => invoke("cmd_transcribe_clip", { audio }),
  evaluate: (topic: FeynmanTopic, explanation: string): Promise<FeynmanAttempt> =>
    invoke("cmd_feynman_evaluate", { topic, explanation }),
  attempts: (topicKey: string): Promise<FeynmanAttempt[]> =>
    invoke("cmd_feynman_attempts", { topicKey }),
  mastered: (topicKeys: string[]): Promise<string[]> =>
    invoke("cmd_feynman_mastered", { topicKeys }),
  /** [已能讲清, 知识点总数]：学习仪表盘汇总用。 */
  masterySummary: (): Promise<[number, number]> => invoke("cmd_feynman_mastery_summary"),
};

/** 与后端 FeynmanTopic::key 一致：同一话题的多次复述按它归在一起。 */
export function feynmanTopicKey(topic: FeynmanTopic): string {
  return topic.kind === "concept" ? `concept:${topic.concept_id}` : `range:${topic.video_id}:${topic.start_ms}`;
}

/**
 * 模拟考试：按双向细目表从整门课的题库里组一张限时的卷子，交卷后批改、出试卷分析。
 * 出卷和 AI 批改都在后台跑：命令立即返回，进度和结果走事件（`mock-exam:<courseId>`、
 * `mock-exam-grade:<attemptId>`）。
 */
export const mockExam = {
  /** 出卷对话框里的细目表预览（不调模型）。 */
  preview: (courseId: string, spec: ExamSpec): Promise<ExamPreview> =>
    invoke("cmd_mock_exam_preview", { courseId, spec }),
  /** 后台是不是正在给这门课出卷（离开页面再回来时接上）。 */
  creating: (courseId: string): Promise<boolean> => invoke("cmd_mock_exam_creating", { courseId }),
  /** 出一张卷子；等到出好才 resolve。 */
  create: async (
    courseId: string,
    spec: ExamSpec,
    onProgress: (progress: number, label: string) => void,
  ): Promise<ExamSummary> => {
    let resolveDone!: (exam: ExamSummary) => void;
    let rejectDone!: (error: unknown) => void;
    const done = new Promise<ExamSummary>((res, rej) => {
      resolveDone = res;
      rejectDone = rej;
    });
    // 先注册监听再 invoke，避免漏掉早到的事件。
    const unlisten = await listen<ExamCreateEvent>(`mock-exam:${courseId}`, (evt) => {
      const e = evt.payload;
      if (e.type === "progress") onProgress(e.progress, e.label);
      else if (e.type === "done") resolveDone(e.exam);
      else rejectDone(new Error(e.message));
    });
    try {
      await invoke("cmd_mock_exam_create", { courseId, spec });
      return await done;
    } catch (err) {
      rejectDone(err);
      throw err;
    } finally {
      unlisten();
    }
  },
  cancelCreate: (courseId: string): Promise<void> => invoke("cmd_mock_exam_cancel_create", { courseId }),
  list: (courseId: string): Promise<ExamSummary[]> => invoke("cmd_mock_exam_list", { courseId }),
  get: (examId: string): Promise<ExamRecord> => invoke("cmd_mock_exam_get", { examId }),
  rename: (examId: string, title: string): Promise<void> =>
    invoke("cmd_mock_exam_rename", { examId, title }),
  remove: (examId: string): Promise<void> => invoke("cmd_mock_exam_delete", { examId }),
  attempts: (examId: string): Promise<ExamAttempt[]> => invoke("cmd_mock_exam_attempts", { examId }),
  attempt: (attemptId: string): Promise<ExamAttempt> => invoke("cmd_mock_exam_attempt", { attemptId }),
  /** 开始作答：有没交的就接着做，没有就新开一份。 */
  open: (examId: string): Promise<ExamAttempt> => invoke("cmd_mock_exam_open", { examId }),
  /** 自动保存，返回保存时间。 */
  save: (attemptId: string, answers: ExamAnswers, elapsedMs: number): Promise<number> =>
    invoke("cmd_mock_exam_save", { attemptId, answers, elapsedMs }),
  removeAttempt: (attemptId: string): Promise<void> =>
    invoke("cmd_mock_exam_delete_attempt", { attemptId }),
  /** 交卷：客观题当场判完返回；主观题在后台批（listenGrade 收进度）。 */
  submit: (attemptId: string, answers: ExamAnswers, elapsedMs: number): Promise<ExamAttempt> =>
    invoke("cmd_mock_exam_submit", { attemptId, answers, elapsedMs }),
  /** 接着批，或把 AI 没批成的题再交给 AI；返回是否起了批改。 */
  grade: (attemptId: string, retryFailed: boolean): Promise<boolean> =>
    invoke("cmd_mock_exam_grade", { attemptId, retryFailed }),
  grading: (attemptId: string): Promise<boolean> => invoke("cmd_mock_exam_grading", { attemptId }),
  cancelGrading: (attemptId: string): Promise<void> =>
    invoke("cmd_mock_exam_cancel_grading", { attemptId }),
  listenGrade: (
    attemptId: string,
    handlers: {
      onProgress?: (progress: ExamGradeProgress) => void;
      onDone?: (attempt: ExamAttempt) => void;
      onError?: (message: string) => void;
    },
  ): Promise<() => void> =>
    listen<ExamGradeEvent>(`mock-exam-grade:${attemptId}`, (evt) => {
      const e = evt.payload;
      if (e.type === "progress") handlers.onProgress?.(e.progress);
      else if (e.type === "done") handlers.onDone?.(e.attempt);
      else handlers.onError?.(e.message);
    }),
  /** 自己评一道主观题：勾答到的要点，或直接给分。 */
  selfGrade: (
    attemptId: string,
    key: string,
    hits: boolean[] | null,
    score: number | null,
  ): Promise<ExamAttempt> => invoke("cmd_mock_exam_self_grade", { attemptId, key, hits, score }),
  report: (attemptId: string): Promise<ExamReport> => invoke("cmd_mock_exam_report", { attemptId }),
  history: (courseId: string): Promise<ExamHistoryPoint[]> => invoke("cmd_mock_exam_history", { courseId }),
  /** 「针对丢分再出一张」的出卷参数。 */
  followupSpec: (attemptId: string): Promise<ExamSpec> =>
    invoke("cmd_mock_exam_followup_spec", { attemptId }),
};
