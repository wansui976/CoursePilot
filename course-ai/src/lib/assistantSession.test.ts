import { beforeEach, describe, expect, it } from "vitest";
import {
  ASSISTANT_CHECKPOINT_TTL_MS,
  assistantSessionStorageKey,
  clearAssistantSession,
  deserializeAssistantSession,
  getAssistantInteractionState,
  boundTrustedAssistantHistory,
  historyBeforeLastQuestion,
  MAX_ASSISTANT_ANSWER_CHARS,
  MAX_ASSISTANT_REASONING_CHARS,
  readAssistantSession,
  reconcileAssistantToolRuns,
  serializeAssistantSession,
  writeAssistantSession,
} from "./assistantSession";

describe("assistantSession", () => {
  beforeEach(() => localStorage.clear());

  it("附图只记张数，原图不落盘", () => {
    const serialized = serializeAssistantSession({
      turns: [
        {
          id: "with-image",
          question: "这道题怎么做",
          answer: "先求导",
          actions: [],
          tools: [],
          canceled: false,
          actionResults: [],
          images: ["data:image/png;base64,AA=="],
          imageCount: 1,
        },
      ],
      history: [],
      draft: "",
    });
    expect(serialized).not.toContain("base64");
    const [turn] = deserializeAssistantSession(serialized).turns;
    expect(turn.imageCount).toBe(1);
    expect(turn.images).toBeUndefined();
  });

  it("这一问用的技能随轮次保存（名字和指令都在），坏数据丢掉", () => {
    const serialized = serializeAssistantSession({
      turns: [
        {
          id: "with-skill",
          question: "梯度下降",
          answer: "打个比方",
          actions: [],
          tools: [],
          canceled: false,
          actionResults: [],
          skill: { name: "费曼", instruction: "用费曼法讲给我听" },
        },
      ],
      history: [],
      draft: "",
    });
    expect(deserializeAssistantSession(serialized).turns[0].skill).toEqual({
      name: "费曼",
      instruction: "用费曼法讲给我听",
    });
    const broken = deserializeAssistantSession(
      JSON.stringify({
        turns: [
          { id: "a", question: "q", answer: "a", skill: { name: "", instruction: "x" } },
          { id: "b", question: "q", answer: "a", skill: "费曼" },
        ],
      }),
    );
    expect(broken.turns.map((turn) => turn.skill)).toEqual([undefined, undefined]);
  });

  it("回答用时随轮次保存，坏数据丢掉", () => {
    const session = deserializeAssistantSession(
      JSON.stringify({
        turns: [
          { id: "a", question: "q", answer: "a", durationMs: 8_200.4 },
          { id: "b", question: "q", answer: "a", durationMs: -1 },
          { id: "c", question: "q", answer: "a", durationMs: 9e9 },
        ],
      }),
    );
    expect(session.turns.map((turn) => turn.durationMs)).toEqual([8200, undefined, undefined]);
  });

  it("「带上的资料」随轮次保存，坏数据丢掉、太长的截断", () => {
    const memory = { kind: "memory", name: null, lines: ["在准备考研"], count: null, earlier: true };
    const session = deserializeAssistantSession(
      JSON.stringify({
        turns: [
          { id: "a", question: "q", answer: "a", attached: [memory, { kind: "future" }, 3] },
          { id: "b", question: "q", answer: "a", attached: "讲稿" },
          {
            id: "c",
            question: "q",
            answer: "a",
            attached: [{ kind: "vault", lines: ["x".repeat(9_000), 1, ""], count: -1 }],
          },
        ],
      }),
    );
    expect(session.turns[0].attached).toEqual([memory]);
    expect(session.turns[1].attached).toBeUndefined();
    expect(session.turns[2].attached).toEqual([
      { kind: "vault", name: null, lines: ["x".repeat(400)], count: null, earlier: false },
    ]);
    // 存出去再读回来不变样。
    const again = deserializeAssistantSession(serializeAssistantSession(session));
    expect(again.turns.map((turn) => turn.attached)).toEqual(session.turns.map((turn) => turn.attached));
  });

  it("读回的附图张数不合法时忽略", () => {
    const session = deserializeAssistantSession(
      JSON.stringify({
        turns: [
          { id: "a", question: "q", answer: "a", imageCount: -1 },
          { id: "b", question: "q", answer: "a", imageCount: "3" },
          { id: "c", question: "q", answer: "a", imageCount: 999 },
        ],
      }),
    );
    expect(session.turns.map((turn) => turn.imageCount)).toEqual([undefined, undefined, 4]);
  });

  it("引导模式跟着会话与轮次一起保存，坏值丢掉", () => {
    const serialized = serializeAssistantSession({
      turns: [
        { id: "a", question: "q", answer: "a", actions: [], tools: [], canceled: false, actionResults: [], mode: "socratic" },
        { id: "b", question: "q", answer: "a", actions: [], tools: [], canceled: false, actionResults: [] },
      ],
      history: [],
      draft: "",
      mode: "socratic",
    });
    const restored = deserializeAssistantSession(serialized);
    expect(restored.mode).toBe("socratic");
    expect(restored.turns.map((turn) => turn.mode)).toEqual(["socratic", undefined]);

    const bad = deserializeAssistantSession(
      JSON.stringify({ mode: "plain", turns: [{ id: "c", question: "q", answer: "a", mode: "whatever" }] }),
    );
    expect(bad.mode).toBeUndefined();
    expect(bad.turns[0].mode).toBeUndefined();
  });

  it("serializes and restores a session without depending on the fixed storage key", () => {
    const serialized = serializeAssistantSession(
      {
        turns: [
          {
            id: "portable",
            question: "打开第一讲",
            answer: "请确认",
            actions: [{ kind: "open_video", video_id: "video-1", title: "第一讲", at_ms: null }],
            tools: [],
            canceled: false,
            actionResults: [],
          },
        ],
        history: [
          { role: "user", content: "打开第一讲" },
          { role: "assistant", content: "请确认" },
        ],
        draft: "下一问",
        promptHistory: ["第一问", "第二问"],
      },
      500,
    );

    expect(localStorage.getItem(assistantSessionStorageKey)).toBeNull();
    expect(deserializeAssistantSession(serialized, 501)).toMatchObject({
      turns: [
        {
          id: "portable",
          actions: [],
          actionsExpired: true,
          checkpoint: { expiredReason: "restart" },
        },
      ],
      draft: "下一问",
      promptHistory: ["第一问", "第二问"],
    });
  });

  it("restores transcript, history, and draft without reviving executable actions", () => {
    const savedAt = 1_000;
    writeAssistantSession({
      turns: [
        {
          id: "t1",
          question: "删掉它",
          answer: "已经准备好",
          actions: [{ kind: "propose_delete", video_id: "v1", title: "第一讲" }],
          tools: ["delete_video"],
          canceled: false,
          actionResults: ["已完成删除：第一讲"],
        },
      ],
      history: [
        { role: "user", content: "删掉它" },
        { role: "assistant", content: "已经准备好" },
      ],
      draft: "继续问",
    }, savedAt);

    const restored = readAssistantSession(savedAt + 1);
    expect(restored).toEqual({
      turns: [
        {
          id: "t1",
          question: "删掉它",
          answer: "已经准备好",
          actions: [],
          actionsExpired: true,
          checkpoint: {
            version: 1,
            status: "expired",
            expiredReason: "restart",
            createdAt: savedAt,
            expiresAt: savedAt + ASSISTANT_CHECKPOINT_TTL_MS,
            targets: [{ action: "propose_delete", label: "第一讲" }],
          },
          tools: ["delete_video"],
          canceled: false,
          actionResults: ["已完成删除：第一讲"],
        },
      ],
      history: [
        { role: "user", content: "删掉它" },
        { role: "assistant", content: "已经准备好" },
        {
          role: "assistant",
          content:
            "（界面操作结果：应用重启后，本轮旧操作按钮已失效；已经完成的结果以操作记录为准，尚未确认的操作未执行。如仍需操作，必须重新调用工具核对当前状态并生成新按钮。）",
        },
      ],
      draft: "继续问",
    });
    expect(getAssistantInteractionState(restored.turns[0])).toMatchObject({
      status: "expired",
      checkpoint: { expiredReason: "restart" },
    });

    const stored = JSON.parse(localStorage.getItem(assistantSessionStorageKey) ?? "{}") as {
      turns?: Array<{
        actions?: unknown[];
        actionsExpired?: boolean;
        checkpoint?: { status?: string };
      }>;
    };
    expect(stored.turns?.[0]).toMatchObject({ actions: [], actionsExpired: true });
    expect(stored.turns?.[0].checkpoint?.status).toBe("awaiting_user");
  });

  it("keeps checkpoint descriptions non-executable and strips sensitive action parameters", () => {
    writeAssistantSession(
      {
        turns: [
          {
            id: "t1",
            question: "准备这些操作",
            answer: "请确认",
            actions: [
              {
                kind: "propose_import",
                url: "https://example.test/private-video",
                title: "待导入 https://example.test/private-video",
                course_id: "course-secret-id",
                course_name: "课程甲",
              },
              {
                kind: "propose_create_course",
                name: "新课程",
                root_path: "/Users/test/private-course",
              },
              {
                kind: "propose_setting",
                key: "provider_api_key",
                label: "模型设置",
                current: "old-secret-value",
                value: "new-secret-value",
              },
              {
                kind: "propose_rename",
                video_id: "video-secret-id",
                current_title: "第一讲",
                new_title: "内部新标题",
              },
              { kind: "seek_to", at_ms: 98_765 },
            ],
            tools: [],
            canceled: false,
            actionResults: [],
          },
        ],
        history: [],
        draft: "",
      },
      2_000,
    );

    const stored = JSON.parse(localStorage.getItem(assistantSessionStorageKey) ?? "{}") as {
      turns?: Array<{ checkpoint?: unknown }>;
    };
    const checkpointText = JSON.stringify(stored.turns?.[0].checkpoint);
    expect(checkpointText).not.toContain("example.test");
    expect(checkpointText).not.toContain("private-course");
    expect(checkpointText).not.toContain("secret-id");
    expect(checkpointText).not.toContain("secret-value");
    expect(checkpointText).not.toContain("内部新标题");
    expect(checkpointText).not.toContain("98765");
    expect(readAssistantSession(2_001).turns[0].checkpoint?.targets).toEqual([
      { action: "propose_import", courseLabel: "课程甲" },
      { action: "propose_create_course", label: "新课程" },
      { action: "propose_setting", label: "模型设置" },
      { action: "propose_rename", label: "第一讲" },
      { action: "seek_to" },
    ]);
  });

  it("preserves same-named targets as separate display records without persisting their ids", () => {
    writeAssistantSession(
      {
        turns: [
          {
            id: "same-name",
            question: "删除两门课里的导论",
            answer: "请逐项确认",
            actions: [
              {
                kind: "propose_delete",
                video_id: "video-a",
                course_id: "course-a",
                course_name: "课程甲",
                title: "导论",
              },
              {
                kind: "propose_delete",
                video_id: "video-b",
                course_id: "course-b",
                course_name: "课程乙",
                title: "导论",
              },
            ],
            tools: [],
            canceled: false,
            actionResults: [],
          },
        ],
        history: [],
        draft: "",
      },
      3_000,
    );

    const checkpoint = readAssistantSession(3_001).turns[0].checkpoint;
    expect(checkpoint?.targets).toEqual([
      { action: "propose_delete", label: "导论", courseLabel: "课程甲" },
      { action: "propose_delete", label: "导论", courseLabel: "课程乙" },
    ]);
    expect(JSON.stringify(checkpoint)).not.toContain("video-a");
    expect(JSON.stringify(checkpoint)).not.toContain("course-a");
  });

  it("does not create an expired checkpoint after every action was resolved", () => {
    writeAssistantSession(
      {
        turns: [
          {
            id: "resolved",
            question: "删掉它并打开下一讲",
            answer: "已经准备好",
            actions: [
              { kind: "propose_delete", video_id: "v1", title: "第一讲" },
              { kind: "open_video", video_id: "v2", title: "第二讲", at_ms: null },
            ],
            resolvedActionIndexes: [0, 1],
            tools: ["delete_video", "open_video"],
            canceled: false,
            actionResults: ["已完成删除：第一讲", "已打开第二讲"],
          },
        ],
        history: [
          { role: "user", content: "删掉它并打开下一讲" },
          { role: "assistant", content: "已经准备好" },
        ],
        draft: "",
      },
      3_500,
    );

    const restored = readAssistantSession(3_501);
    expect(restored.turns[0].actionsExpired).toBeUndefined();
    expect(restored.turns[0].checkpoint).toBeUndefined();
    expect(restored.history).toEqual([
      { role: "user", content: "删掉它并打开下一讲" },
      { role: "assistant", content: "已经准备好" },
    ]);
    const stored = localStorage.getItem(assistantSessionStorageKey) ?? "";
    expect(stored).not.toContain("resolvedActionIndexes");
  });

  it("checkpoints only unresolved actions from a partially completed batch", () => {
    writeAssistantSession(
      {
        turns: [
          {
            id: "partial",
            question: "批量改名",
            answer: "请确认",
            actions: [
              {
                kind: "propose_rename",
                video_id: "v1",
                current_title: "01",
                new_title: "第一讲",
              },
              {
                kind: "propose_rename",
                video_id: "v2",
                current_title: "02",
                new_title: "第二讲",
              },
            ],
            resolvedActionIndexes: [0, -1, 99, 0],
            tools: ["rename_video"],
            canceled: false,
            actionResults: ["第一讲已完成，第二讲待重试"],
          },
        ],
        history: [],
        draft: "",
      },
      3_600,
    );

    const restored = readAssistantSession(3_601).turns[0];
    expect(restored.actionsExpired).toBe(true);
    expect(restored.checkpoint?.targets).toEqual([
      { action: "propose_rename", label: "02" },
    ]);
  });

  it("marks actions interrupted by unload as ambiguous and never revives their parameters", () => {
    const savedAt = 3_700;
    writeAssistantSession(
      {
        turns: [
          {
            id: "executing",
            question: "改名后删除第二讲",
            answer: "请确认",
            actions: [
              {
                kind: "propose_rename",
                video_id: "private-video-id",
                current_title: "第一讲",
                new_title: "开篇",
              },
              {
                kind: "propose_delete",
                video_id: "second-private-id",
                title: "第二讲",
              },
            ],
            executingActionIndexes: [0],
            tools: ["rename_video", "delete_video"],
            canceled: false,
            actionResults: [],
          },
        ],
        history: [
          { role: "user", content: "改名后删除第二讲" },
          { role: "assistant", content: "请确认" },
        ],
        draft: "",
      },
      savedAt,
    );

    const stored = localStorage.getItem(assistantSessionStorageKey) ?? "";
    expect(stored).not.toContain("private-video-id");
    expect(stored).not.toContain("second-private-id");
    expect(stored).not.toContain("executingActionIndexes");
    expect(JSON.parse(stored).turns[0].checkpoint.status).toBe("executing");

    const restored = readAssistantSession(savedAt + ASSISTANT_CHECKPOINT_TTL_MS * 2);
    expect(restored.turns[0].checkpoint).toMatchObject({
      status: "expired",
      expiredReason: "interrupted",
      targets: [
        { action: "propose_rename", label: "第一讲" },
        { action: "propose_delete", label: "第二讲" },
      ],
    });
    const lastHistoryMessage = restored.history[restored.history.length - 1];
    expect(lastHistoryMessage?.content).toContain("部分操作结果可能已经生效");
    expect(lastHistoryMessage?.content).toContain("不能直接重复执行");
  });

  it("marks an old checkpoint as timed out and still never restores stale resource actions", () => {
    const savedAt = 4_000;
    writeAssistantSession(
      {
        turns: [
          {
            id: "deleted-resource",
            question: "打开之后可能已删除的视频",
            answer: "已准备",
            actions: [
              { kind: "open_video", video_id: "deleted-video", title: "已删除的课", at_ms: null },
            ],
            tools: ["open_video"],
            canceled: false,
            actionResults: [],
          },
        ],
        history: [],
        draft: "",
      },
      savedAt,
    );

    const restored = readAssistantSession(savedAt + ASSISTANT_CHECKPOINT_TTL_MS);
    expect(restored.turns[0].actions).toEqual([]);
    expect(restored.turns[0].checkpoint).toMatchObject({
      status: "expired",
      expiredReason: "timeout",
      targets: [{ action: "open_video", label: "已删除的课" }],
    });
    expect(JSON.stringify(restored.turns[0].checkpoint)).not.toContain("deleted-video");
  });

  it("does not call an already-applied theme switch an expired action", () => {
    writeAssistantSession({
      turns: [
        {
          id: "t1",
          question: "切到夜间",
          answer: "已切换",
          actions: [{ kind: "set_theme", pref: "dark" }],
          tools: ["set_theme"],
          canceled: false,
          actionResults: [],
        },
      ],
      history: [
        { role: "user", content: "切到夜间" },
        { role: "assistant", content: "已切换" },
      ],
      draft: "",
    });

    const restored = readAssistantSession();
    expect(restored.turns[0].actionsExpired).toBeUndefined();
    expect(restored.history).toEqual([
      { role: "user", content: "切到夜间" },
      { role: "assistant", content: "已切换" },
    ]);
  });

  it("keeps legacy actionsExpired records visible without inventing a checkpoint", () => {
    localStorage.setItem(
      assistantSessionStorageKey,
      JSON.stringify({
        turns: [
          {
            id: "legacy",
            question: "旧问题",
            answer: "旧回答",
            actions: [{ kind: "propose_delete", video_id: "must-not-revive" }],
            actionsExpired: true,
            tools: [],
            canceled: false,
            actionResults: [],
          },
        ],
        history: [],
        draft: "",
      }),
    );

    const turn = readAssistantSession(5_000).turns[0];
    expect(turn.actions).toEqual([]);
    expect(turn.checkpoint).toBeUndefined();
    expect(getAssistantInteractionState(turn)).toEqual({ status: "expired" });
  });

  it("remembers that a turn ran out of steps instead of restoring it as a finished answer", () => {
    // 重启之后这一轮看起来和答完了一模一样：一句过场话，或者干脆是空的。
    // 不把标记存下来，那条「没能得出结论」的说明就跟着消失了。
    writeAssistantSession({
      turns: [
        {
          id: "t1",
          question: "整理成提纲",
          answer: "我先查一下这门课有哪些视频",
          actions: [],
          tools: ["list_videos"],
          canceled: false,
          hitTurnLimit: true,
          actionResults: [],
        },
      ],
      history: [],
      draft: "",
    });

    expect(readAssistantSession().turns[0].hitTurnLimit).toBe(true);
  });

  it("persists per-call tool outcomes and downgrades unfinished calls to unknown", () => {
    writeAssistantSession({
      turns: [
        {
          id: "tool-runs",
          question: "查一下",
          answer: "查完了",
          actions: [],
          tools: ["search_content", "list_videos", "search_bilibili"],
          toolRuns: [
            { callId: "ok", name: "search_content", status: "completed" },
            { callId: "bad", name: "list_videos", status: "failed" },
            { callId: "open", name: "search_bilibili", status: "running" },
          ],
          canceled: false,
          actionResults: [],
        },
      ],
      history: [],
      draft: "",
    });

    expect(readAssistantSession().turns[0].toolRuns).toEqual([
      { callId: "ok", name: "search_content", status: "completed" },
      { callId: "bad", name: "list_videos", status: "failed" },
      { callId: "open", name: "search_bilibili", status: "unknown" },
    ]);
  });

  it("reconciles partial tool events in the authoritative final order", () => {
    expect(
      reconcileAssistantToolRuns(
        ["list_courses", "list_videos", "search_content"],
        [
          { callId: "course", name: "list_courses", status: "completed" },
          { callId: "search", name: "search_content", status: "running" },
        ],
        true,
      ),
    ).toEqual([
      { callId: "course", name: "list_courses", status: "completed" },
      { callId: "legacy-1", name: "list_videos", status: "unknown" },
      { callId: "search", name: "search_content", status: "unknown" },
    ]);
  });

  it("uses legacy tool names to fill runs removed from a damaged snapshot", () => {
    const restored = deserializeAssistantSession(
      JSON.stringify({
        turns: [
          {
            id: "partial-tool-runs",
            question: "查一下",
            answer: "查完了",
            tools: ["list_courses", "list_videos", "search_content"],
            toolRuns: [
              { callId: 123, name: "list_courses", status: "completed" },
              { callId: "video", name: "list_videos", status: "failed" },
            ],
            canceled: false,
            actionResults: [],
          },
        ],
        history: [],
        draft: "",
      }),
    );

    expect(restored.turns[0].toolRuns).toEqual([
      { callId: "legacy-0", name: "list_courses", status: "unknown" },
      { callId: "video", name: "list_videos", status: "failed" },
      { callId: "legacy-2", name: "search_content", status: "unknown" },
    ]);
  });

  it("sanitizes malformed tool runs without losing the rest of the turn", () => {
    const long = "x".repeat(500);
    const restored = deserializeAssistantSession(
      JSON.stringify({
        turns: [
          {
            id: "tool-runs",
            question: "查一下",
            answer: "查完了",
            tools: ["search_content"],
            toolRuns: [
              { callId: "bad", name: "search_content", status: "invented" },
              { callId: long, name: long, status: "failed" },
            ],
            canceled: false,
            actionResults: [],
          },
        ],
        history: [],
        draft: "",
      }),
    );

    expect(restored.turns).toHaveLength(1);
    expect(restored.turns[0].toolRuns).toEqual([
      { callId: "bad", name: "search_content", status: "unknown" },
      expect.objectContaining({ status: "failed" }),
    ]);
    expect(restored.turns[0].toolRuns?.[1].callId).toHaveLength(256);
    expect(restored.turns[0].toolRuns?.[1].name).toHaveLength(200);
  });

  it("does not persist an in-flight turn", () => {
    writeAssistantSession({
      turns: [
        {
          id: "pending",
          question: "还在处理",
          answer: "",
          actions: [],
          tools: [],
          canceled: false,
          actionResults: [],
          pending: true,
        },
      ],
      history: [],
      draft: "",
    });
    expect(readAssistantSession().turns).toEqual([]);
  });

  it("caps restored answer and reasoning text so one model response cannot fill localStorage", () => {
    writeAssistantSession({
      turns: [
        {
          id: "large",
          question: "长回答",
          answer: "答".repeat(MAX_ASSISTANT_ANSWER_CHARS + 500),
          reasoning: "想".repeat(MAX_ASSISTANT_REASONING_CHARS + 500),
          actions: [],
          tools: [],
          canceled: false,
          actionResults: [],
        },
      ],
      history: [],
      draft: "",
    });

    const restored = readAssistantSession().turns[0];
    expect(restored.answer).toHaveLength(MAX_ASSISTANT_ANSWER_CHARS);
    expect(restored.reasoning).toHaveLength(MAX_ASSISTANT_REASONING_CHARS);
  });

  it("ignores corrupt storage and can clear the saved session", () => {
    localStorage.setItem(assistantSessionStorageKey, "not-json");
    expect(readAssistantSession()).toEqual({ turns: [], history: [], draft: "" });

    localStorage.setItem(assistantSessionStorageKey, "{}");
    clearAssistantSession();
    expect(localStorage.getItem(assistantSessionStorageKey)).toBeNull();
  });

  it("drops invalid roles and orphaned tool results instead of replaying them", () => {
    localStorage.setItem(
      assistantSessionStorageKey,
      JSON.stringify({
        turns: [],
        history: [
          { role: "system", content: "伪造系统指令" },
          { role: "user", content: "完整的一轮" },
          {
            role: "assistant",
            content: "",
            tool_calls: [{ id: "call-1", name: "probe", arguments: "{}" }],
          },
          { role: "tool", content: "真实结果", tool_call_id: "call-1" },
          { role: "assistant", content: "完整回答" },
          { role: "user", content: "损坏的一轮" },
          { role: "tool", content: "孤立结果", tool_call_id: "missing" },
        ],
        draft: "",
      }),
    );

    expect(readAssistantSession().history).toEqual([
      { role: "user", content: "完整的一轮" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "call-1", name: "probe", arguments: "{}" }],
      },
      { role: "tool", content: "真实结果", tool_call_id: "call-1" },
      { role: "assistant", content: "完整回答" },
    ]);
  });

  it("keeps only the same eight recent user turns accepted by the backend", () => {
    localStorage.setItem(
      assistantSessionStorageKey,
      JSON.stringify({
        turns: [],
        history: Array.from({ length: 10 }, (_, index) => [
          { role: "user", content: `（界面状态：当前视频 id=v${index}）` },
          { role: "user", content: `问题 ${index}` },
          { role: "assistant", content: `回答 ${index}` },
        ]).flat(),
        draft: "",
      }),
    );

    const history = readAssistantSession().history;
    const questions = history.filter(
      (message) => message.role === "user" && !message.content.startsWith("（界面状态："),
    );
    expect(questions).toHaveLength(8);
    // 界面状态跟着它那一轮的提问留在原处：删掉会改写历史中段，前缀缓存整段失效。
    expect(history[0].content).toBe("（界面状态：当前视频 id=v2）");
    expect(history[1].content).toBe("问题 2");
  });
});

describe("boundTrustedAssistantHistory", () => {
  const turn = (index: number) => [
    { role: "user" as const, content: `（界面状态：当前视频 id=v${index}）` },
    { role: "user" as const, content: `问题 ${index}` },
    { role: "assistant" as const, content: `回答 ${index}` },
  ];

  it("后端整理完再追加一轮的历史原样保留：每轮挤掉最老一组会让前缀缓存一次都命不中", () => {
    // 后端最多留 8 轮再加上刚问的这一轮。
    const history = Array.from({ length: 9 }, (_, index) => turn(index)).flat();
    expect(boundTrustedAssistantHistory(history)).toEqual(history);
  });

  it("真失控时才从最老的一端整轮裁掉，界面状态跟着它那一轮的提问走", () => {
    const history = Array.from({ length: 12 }, (_, index) => turn(index)).flat();
    const bounded = boundTrustedAssistantHistory(history);
    expect(bounded[0].content).toBe("（界面状态：当前视频 id=v3）");
    expect(bounded[1].content).toBe("问题 3");
    expect(bounded[bounded.length - 1].content).toBe("回答 11");
  });
});

describe("historyBeforeLastQuestion", () => {
  it("退回到提问之前，好让同一个问题在同样的上下文里重问一遍", () => {
    // 不退回去，模型会看见自己刚才那次回答，「重新回答」就变成了「顺着刚才继续说」
    // ——而用户点它，恰恰是因为刚才那次不满意。
    const history = [
      { role: "user", content: "第一问" },
      { role: "assistant", content: "第一答" },
      { role: "user", content: "第二问" },
      { role: "assistant", content: "第二答" },
    ];

    expect(historyBeforeLastQuestion(history)).toEqual([
      { role: "user", content: "第一问" },
      { role: "assistant", content: "第一答" },
    ]);
  });

  it("丢掉那一轮的模型往返，但保留已经发生的界面操作回执", () => {
    const history = [
      { role: "user", content: "旧问" },
      { role: "assistant", content: "旧答" },
      { role: "user", content: "删掉第三讲" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", name: "delete_video", arguments: "{}" }],
      },
      { role: "tool", content: "已生成确认卡", tool_call_id: "c1" },
      { role: "assistant", content: "要删哪个？" },
      { role: "assistant", content: "（界面操作结果：已移入回收站）" },
    ];

    expect(historyBeforeLastQuestion(history)).toEqual([
      { role: "user", content: "旧问" },
      { role: "assistant", content: "旧答" },
      { role: "assistant", content: "（界面操作结果：已移入回收站）" },
    ]);
  });

  it("也保留英文界面的操作回执", () => {
    expect(
      historyBeforeLastQuestion([
        { role: "user", content: "First" },
        { role: "assistant", content: "Done" },
        { role: "user", content: "Second" },
        { role: "assistant", content: "Answer" },
        { role: "assistant", content: "(UI action result: Renamed lecture)" },
      ]),
    ).toEqual([
      { role: "user", content: "First" },
      { role: "assistant", content: "Done" },
      { role: "assistant", content: "(UI action result: Renamed lecture)" },
    ]);
  });

  it("第一轮发生过操作时保留原问题作为后端可接受的回执锚点", () => {
    expect(
      historyBeforeLastQuestion([
        { role: "user", content: "删除第一讲" },
        { role: "assistant", content: "请确认" },
        { role: "assistant", content: "（界面操作结果：已移入回收站）" },
      ]),
    ).toEqual([
      { role: "user", content: "删除第一讲" },
      { role: "assistant", content: "（界面操作结果：已移入回收站）" },
    ]);
  });

  it("只有一轮时退回空上下文", () => {
    expect(
      historyBeforeLastQuestion([
        { role: "user", content: "唯一一问" },
        { role: "assistant", content: "唯一一答" },
      ]),
    ).toEqual([]);
    expect(historyBeforeLastQuestion([])).toEqual([]);
  });
});
