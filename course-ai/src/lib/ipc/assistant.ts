/** AI 助手对话与动作执行。 */
import { invoke } from "./invoke";
import { listen } from "@tauri-apps/api/event";
import type {
  AssistantContext,
  AssistantEvent,
  AssistantMessage,
  AssistantReply,
} from "../types";

type AssistantRequestState = {
  cancelRequested: boolean;
  askSettled: boolean;
  askReady: Promise<void>;
  resolveAskReady: () => void;
  replayCancel?: Promise<void>;
};

// `cmd_assistant_ask` registers the request after the frontend has installed its
// listener. A stop click can arrive in that small window, so remember the intent
// locally and replay the cancellation once the ask command has returned.
const assistantRequestStates = new Map<string, AssistantRequestState>();

/** 一次提问的附加项。都不给时请求和原来一样。 */
export interface AssistantAskOptions {
  /** 随问题一起发的图片，data URL。 */
  images?: string[];
  /** 指定用哪个模型；不给则跟随设置里的默认模型。 */
  profileId?: string | null;
  /** 引导（苏格拉底）模式：不直接给答案，一步步反问。 */
  mode?: "socratic";
  /** 这一问选用的技能：指令并进这一问的上下文，系统提示不变。 */
  skill?: AssistantSkillRef;
}

/** 用户自己定义的助手技能（设置 → 大模型 → 助手技能）。会同步到其它设备。 */
export interface AssistantSkill {
  id: string;
  name: string;
  instruction: string;
  created_at: number;
  updated_at: number;
}

/** 助手的长期记忆：关于用户的一句话（`commands/assistant_memory.rs`）。 */
export interface AssistantMemory {
  id: string;
  content: string;
  /** user：自己在设置里写的；assistant：助手提议、自己点了「记住」的。 */
  origin: "user" | "assistant";
  /** 只对这门课有效；null 是所有课程都带。 */
  courseId: string | null;
  /** 那门课现在叫什么；课程还没同步过来或已删掉时为 null。 */
  courseName: string | null;
  /** 记到哪一天为止（YYYY-MM-DD，含这一天）；null 是一直有效。 */
  expiresOn: string | null;
  /** 已经过了那天：不再带进提问，还留着能续。 */
  expired: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AssistantMemoryList {
  /** 「回答时参考这些记忆」开着没有。 */
  enabled: boolean;
  memories: AssistantMemory[];
  /** 最多存几条。 */
  max: number;
}

/** 一问用到的技能：名字和指令都记在那一轮上，技能后来被改、被删，重答照旧。 */
export interface AssistantSkillRef {
  name: string;
  instruction: string;
}

export const assistant = {
  repairImport: (source: string, signals: string[], actions: string[], profileId: string | null): Promise<string | null> =>
    invoke("cmd_assistant_import_repair", { source, signals, actions, profileId }),
  /**
   * 问一句，流式。history 传上一轮返回的 history 即可续聊；requestId 用来精确停止这一轮。
   *
   * 与问答那条流一样：命令立刻返回、活儿在后台跑，事件（含最终 done / error）实时到达。
   * 先注册监听再 invoke，避免漏掉早到的事件。
   */
  ask: async (
    query: string,
    context: AssistantContext | undefined,
    history: AssistantMessage[] | undefined,
    requestId: string,
    onEvent: (e: AssistantEvent) => void = () => {},
    options: AssistantAskOptions = {},
  ): Promise<AssistantReply> => {
    let resolveAskReady!: () => void;
    const askReady = new Promise<void>((resolve) => {
      resolveAskReady = resolve;
    });
    const requestState: AssistantRequestState = {
      cancelRequested: false,
      askSettled: false,
      askReady,
      resolveAskReady,
    };
    assistantRequestStates.set(requestId, requestState);
    let resolveReply!: (reply: AssistantReply) => void;
    let rejectReply!: (error: unknown) => void;
    const reply = new Promise<AssistantReply>((res, rej) => {
      resolveReply = res;
      rejectReply = rej;
    });
    // A command/configuration error can reject before `reply` is awaited. Attach
    // a sink immediately so that an early event error never becomes unhandled.
    void reply.catch(() => {});
    let unlisten: (() => void) | undefined;
    try {
      unlisten = await listen<AssistantEvent>(
        `assistant-stream:${requestId}`,
        (evt) => {
          const e = evt.payload;
          if (e.type === "done") resolveReply(e.reply);
          else if (e.type === "error") rejectReply(new Error(e.message));
          else onEvent(e);
        },
      );
      // 命令本身只在「未配置大模型」这类配置错误时才 reject。
      await invoke("cmd_assistant_ask", {
        query,
        context,
        history,
        requestId,
        ...(options.images?.length ? { images: options.images } : {}),
        ...(options.profileId ? { profileId: options.profileId } : {}),
        ...(options.mode ? { mode: options.mode } : {}),
        ...(options.skill ? { skill: options.skill } : {}),
      });
      requestState.askSettled = true;
      if (requestState.cancelRequested) {
        // The first cancel may have run before the backend registered this id.
        // Replay it after the ask command has completed registration. A failed
        // replay must not tear down the stream: the backend may still be running,
        // and its eventual done/error event is the only trustworthy terminal state.
        requestState.replayCancel = invoke<void>("cmd_cancel_assistant", {
          requestId,
        });
        void requestState.replayCancel.catch(() => {});
      }
      requestState.resolveAskReady();
      // cancel() exposes replay failures to the caller. The stream must not await
      // that transport call: done/error still has to settle and release the listener
      // even if the cancel invoke itself never returns.
      return await reply;
    } finally {
      requestState.askSettled = true;
      requestState.resolveAskReady();
      // invoke 自身失败时直接沿用它的拒绝；不能再 reject 尚无人等待的 reply，
      // 否则同一个配置错误会额外制造一条 unhandledRejection。
      if (assistantRequestStates.get(requestId) === requestState) {
        assistantRequestStates.delete(requestId);
      }
      unlisten?.();
    }
  },
  skills: {
    list: (): Promise<AssistantSkill[]> => invoke("cmd_assistant_skills"),
    /** id 不给是新建。名字重了、太长、有空格时后端报错，错误是给人看的一句话。 */
    save: (skill: { id?: string | null; name: string; instruction: string }): Promise<AssistantSkill> =>
      invoke("cmd_save_assistant_skill", {
        id: skill.id ?? null,
        name: skill.name,
        instruction: skill.instruction,
      }),
    remove: (id: string): Promise<void> => invoke("cmd_delete_assistant_skill", { id }),
  },
  memories: {
    list: (): Promise<AssistantMemoryList> => invoke("cmd_assistant_memories"),
    /**
     * id 不给是新记一条；同一门课（或同样是所有课程）里同一句话已经记过就返回那条。
     * courseId、expiresOn 是范围，改一条时也照它们写：不给就是所有课程、一直有效。
     */
    save: (memory: {
      id?: string | null;
      content: string;
      origin?: AssistantMemory["origin"];
      courseId?: string | null;
      expiresOn?: string | null;
    }): Promise<AssistantMemory> =>
      invoke("cmd_save_assistant_memory", {
        id: memory.id ?? null,
        content: memory.content,
        origin: memory.origin ?? "user",
        courseId: memory.courseId ?? null,
        expiresOn: memory.expiresOn ?? null,
      }),
    remove: (id: string): Promise<void> => invoke("cmd_delete_assistant_memory", { id }),
    setEnabled: (enabled: boolean): Promise<void> => invoke("cmd_set_assistant_memory_enabled", { enabled }),
  },
  cancel: async (requestId: string): Promise<void> => {
    const requestState = assistantRequestStates.get(requestId);
    if (!requestState) {
      return invoke("cmd_cancel_assistant", { requestId });
    }

    const needsReplay = !requestState.askSettled;
    requestState.cancelRequested = true;
    const initial = invoke<void>("cmd_cancel_assistant", { requestId }).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    if (needsReplay) {
      await requestState.askReady;
      if (requestState.replayCancel) return requestState.replayCancel;
    }

    const outcome = await initial;
    if (!outcome.ok) throw outcome.error;
  },
};
