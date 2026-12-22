import { beforeEach, describe, expect, it } from "vitest";
import {
  createAssistantConversation,
  readAssistantConversations,
} from "@/lib/assistantConversations";
import type { AssistantSession, AssistantTurnRecord } from "@/lib/assistantSession";
import { findResumableConversation } from "./resume";

const NOW = 1_800_000_000_000;

function turn(question: string, over: Partial<AssistantTurnRecord> = {}): AssistantTurnRecord {
  return {
    id: `turn-${question}`,
    question,
    answer: "讲过了",
    actions: [],
    tools: [],
    canceled: false,
    actionResults: [],
    context: { course_id: "c1", video_id: "v1", position_ms: null },
    ...over,
  };
}

function conversation(id: string, minutesAgo: number, turns: AssistantTurnRecord[]) {
  const session: AssistantSession = { turns, history: [], draft: "" };
  createAssistantConversation({ id, session, now: NOW - minutesAgo * 60_000 });
}

function find(context: { course_id: string | null; video_id: string | null }) {
  return findResumableConversation(readAssistantConversations(NOW), { ...context, position_ms: null }, NOW);
}

const guided = (done: boolean) =>
  `想想看\n\`\`\`socratic\n${JSON.stringify({ step: 2, total: 4, options: ["甲"], done })}\n\`\`\``;

describe("findResumableConversation", () => {
  beforeEach(() => localStorage.clear());

  it("给的是最后问的那句，不是对话标题（第一句）", () => {
    conversation("a", 60, [turn("秩是什么"), turn("怎么求秩")]);
    createAssistantConversation({ id: "blank", now: NOW });
    expect(find({ course_id: "c1", video_id: "v1" })).toMatchObject({
      id: "a",
      question: "怎么求秩",
      sameVideo: true,
      unfinished: null,
    });
  });

  it("没问过这一讲就给同一门课里最近的；没打开课程、或只有当前这段时不给", () => {
    conversation("old", 30, [turn("旧的", { context: { course_id: "c1", video_id: "v7", position_ms: null } })]);
    conversation("recent", 15, [turn("新的", { context: { course_id: "c1", video_id: "v2", position_ms: null } })]);
    createAssistantConversation({ id: "blank", now: NOW });
    expect(find({ course_id: "c1", video_id: "v3" })).toMatchObject({ id: "recent", sameVideo: false });
    expect(find({ course_id: "c1", video_id: null })).toMatchObject({ id: "recent" });
    expect(find({ course_id: null, video_id: null })).toBeNull();
    expect(find({ course_id: "c2", video_id: "v9" })).toBeNull();

    localStorage.clear();
    conversation("current", 1, [turn("正在问的")]);
    expect(find({ course_id: "c1", video_id: "v1" })).toBeNull();
  });

  it("刚点「新对话」离开的那段不马上摆回来，也不拿更早的冒充上次", () => {
    conversation("older", 600, [turn("昨天的")]);
    conversation("just-left", 2, [turn("刚才的")]);
    createAssistantConversation({ id: "blank", now: NOW });
    expect(find({ course_id: "c1", video_id: "v1" })).toBeNull();
  });

  it("认得出没答完的和引导到一半的", () => {
    const cases: [AssistantTurnRecord, string | null][] = [
      [turn("失败", { failed: "断网了" }), "failed"],
      [turn("停掉", { canceled: true, answer: "" }), "failed"],
      [turn("引导中", { mode: "socratic", answer: guided(false) }), "guided"],
      [turn("引导完", { mode: "socratic", answer: guided(true) }), null],
    ];
    for (const [last, unfinished] of cases) {
      localStorage.clear();
      conversation("a", 60, [last]);
      createAssistantConversation({ id: "blank", now: NOW });
      expect(find({ course_id: "c1", video_id: "v1" })?.unfinished, last.question).toBe(unfinished);
    }
  });
});
