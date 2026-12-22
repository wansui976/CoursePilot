import { readAssistantConversation, type AssistantConversationsState } from "@/lib/assistantConversations";
import type { AssistantContext } from "@/lib/types";
import { splitSocratic } from "./socratic";

/** 往回最多翻几段对话：都是空的或读坏了就算了，不为一行提示把所有会话都读一遍。 */
const MAX_LOOKBACK = 5;
/** 刚离开的那段不提：用户点「新对话」就是不想接着它，马上又摆回眼前像没清掉。 */
const JUST_LEFT_MS = 10 * 60_000;

export interface ResumableConversation {
  id: string;
  /** 上次最后问的那一句。 */
  question: string;
  updatedAt: number;
  /** 问的就是现在这一讲；否则只是同一门课。 */
  sameVideo: boolean;
  /** 没完的原因：failed 上次没答完（失败或被停掉），guided 引导到一半。答完了的为 null。 */
  unfinished: "failed" | "guided" | null;
}

/**
 * 新对话开在一门课里时，接得上的上一段对话：先找问过这一讲的，没有再找问过这门课的，各取最近的。
 * 只看本机存着的会话，不请求模型；没打开课程时不猜，历史列表就在旁边。
 */
export function findResumableConversation(
  state: AssistantConversationsState,
  context: AssistantContext,
  now = Date.now(),
): ResumableConversation | null {
  const { video_id: videoId, course_id: courseId } = context;
  if (!videoId && !courseId) return null;
  const others = state.conversations.filter((conversation) => conversation.id !== state.activeId);
  const inVideo = videoId
    ? others.filter((conversation) => conversation.sources?.some((source) => source.video_id === videoId))
    : [];
  const inCourse = courseId
    ? others.filter((conversation) => conversation.sources?.some((source) => source.course_id === courseId))
    : [];
  const candidates = [...new Set([...inVideo, ...inCourse])].slice(0, MAX_LOOKBACK);
  for (const summary of candidates) {
    const turns = readAssistantConversation(summary.id, now)?.session.turns ?? [];
    const last = turns[turns.length - 1];
    const question = last?.question.trim();
    if (!last || !question) continue;
    if (now - summary.updatedAt < JUST_LEFT_MS) return null;
    const guidedMidway =
      last.mode === "socratic" && !(splitSocratic(last.answer).block?.done ?? false);
    return {
      id: summary.id,
      question,
      updatedAt: summary.updatedAt,
      sameVideo: inVideo.includes(summary),
      unfinished: last.failed || last.canceled ? "failed" : guidedMidway ? "guided" : null,
    };
  }
  return null;
}
