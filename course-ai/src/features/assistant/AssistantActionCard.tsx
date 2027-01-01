import { ImportRepair } from "@/features/library/ImportRepair";
import { useEffect, useMemo, useRef, useState } from "react";
import { qk } from "@/lib/queryKeys";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  ChevronRight,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import i18n from "@/i18n";
import { formatDay, formatMs as formatClockMs } from "@/lib/time";
import { Button } from "@/ui/button";
import { humanizeError } from "@/lib/errors";
import { bilibiliLoginStateOnce, probeImport } from "@/lib/importProbeCache";
import { ipc } from "@/lib/ipc";
import { isAppError } from "@/lib/ipc/error";
import { clearTasksForScope } from "@/lib/backgroundTasks";
import { useTaskNotices } from "@/lib/taskNotices";
import { notesCoordinator } from "@/lib/notesCoordinator";
import { titleRepeatsUrl } from "@/lib/sourceUrl";
import { displayTitle } from "@/lib/videoTitle";
import type { AssistantAction, ObsidianUndo } from "@/lib/types";
import { lineDiff, sectionAfter } from "@/lib/lineDiff";
import { isBilibiliUrl } from "@/lib/sourceUrl";
import { canStudyOnline, createOnlineLecture, resolveBilibiliLink } from "@/lib/onlineLecture";
import { isMobile } from "@/lib/platform";

/**
 * 助手动作的渲染。
 *
 * 后端那些 `propose_*` 的工具**一个字节都没改**，只是把「打算做什么」记了下来。
 * 真正动手的是这里的按钮。
 *
 * 为什么值得这么绕：风险的大头不是「AI 决定删东西」，而是**它认错了对象**——
 * 你说「删掉刚才那个」，它删了另一个。所以必须把它解析出来的目标原样摆出来。
 */

type Proposal = Exclude<
  AssistantAction,
  { kind: "open_video" } | { kind: "seek_to" } | { kind: "set_theme" }
>;

export interface AssistantActionOutcome {
  /** 已经不应再显示确认按钮的动作。 */
  resolvedActions: readonly AssistantAction[];
  /** 本次执行尝试已经结束、应从 executing checkpoint 移除的动作。 */
  finishedActions: readonly AssistantAction[];
  /** 按用户可读顺序追加到操作记录和上下文的回执。 */
  resultMessages: readonly string[];
}

type Status = "pending" | "running" | "paused" | "done" | "failed" | "stale";

/** 标题识别最多等这么久：yt-dlp 卡住时不能让卡片一直停在「正在识别标题…」。 */
const TITLE_TIMEOUT_MS = 20_000;

/**
 * 动作执行完必须让相关列表失效。
 *
 * 少了这一步，就是「确认了但名字没变」——库里其实已经改好了，是界面还在拿缓存。
 * 应用里别处的改动都顺带做了失效，而这些卡片直接调 IPC，得自己补上。
 * 按前缀失效：卡片不知道视频属于哪门课，`["videos"]` 能盖住所有 `["videos", *]`。
 */
async function refreshAfter(action: Proposal, queryClient: QueryClient) {
  if (action.kind === "propose_delete") {
    clearTasksForScope(queryClient, { videoId: action.video_id });
    useTaskNotices.getState().clearScope({ videoId: action.video_id });
  }
  switch (action.kind) {
    case "propose_rename":
    case "propose_import":
      await queryClient.invalidateQueries({ queryKey: qk.videos.all() });
      return;
    case "propose_delete":
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: qk.videos.all() }),
        queryClient.invalidateQueries({ queryKey: qk.trash() }),
      ]);
      return;
    case "propose_create_course":
    case "propose_rename_course":
      await queryClient.invalidateQueries({ queryKey: qk.courses() });
      return;
    case "propose_setting":
      // 设置各处按需读取，没有统一的查询键可失效。
      return;
    case "propose_create_note":
      // 笔记写入走 notesCoordinator 的事件订阅，不经过 query 缓存。
      return;
    case "propose_obsidian_edit":
      // 外部 vault，应用里没有对应查询缓存。
      return;
    case "propose_remember":
    case "propose_forget":
      await queryClient.invalidateQueries({ queryKey: qk.assistantMemories() });
      return;
    case "propose_create_card":
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: qk.srs.countDue() }),
        queryClient.invalidateQueries({ queryKey: qk.srs.cardMarks(action.video_id) }),
        queryClient.invalidateQueries({ queryKey: qk.srs.dueByCourse() }),
      ]);
      return;
  }
}

/**
 * 按正常导入的完整流程走一遍，而不是只调一次裸的下载。
 *
 * 上一版这里只有 `importBilibili(courseId, url)`，结果是：没有字幕、没有清晰度选择、
 * 导入完也不跑流水线——视频进来了却什么都没分析。三件事其实是同一个原因：
 * 那几个参数不给，后端就按「不要字幕」处理；而流水线本来就靠调用方在拿到字幕后主动发起。
 *
 * 字幕轨的优先级与导入对话框保持一致：手打中文 > AI 中文 > 第一条。
 * 两处规则必须一样，否则同一个视频从不同入口导进来会得到不同的字幕。
 */
type ImportResume = {
  importedVideoId?: string;
  onImported?: (videoId: string) => void;
};

/** 已经写给用户看的业务错误，不再交给通用错误映射二次改写。 */
class AssistantActionError extends Error {}

class StaleAssistantActionError extends AssistantActionError {}

function displayActionError(error: unknown) {
  return error instanceof AssistantActionError ? error.message : humanizeError(error);
}

async function processImportedVideo(videoId: string) {
  try {
    await ipc.pipeline.process(videoId);
  } catch (error) {
    throw new AssistantActionError(
      i18n.t("assistantActions.importSuccess", { error: humanizeError(error) }),
    );
  }
}

async function importWithSubtitles(
  courseId: string,
  url: string,
  resume: ImportResume = {},
): Promise<string | undefined> {
  // 下载已经成功、只是后续流水线失败时，从检查点继续。重新 probe / import 会产生重复视频。
  if (resume.importedVideoId) {
    await processImportedVideo(resume.importedVideoId);
    return;
  }

  // B 站没有 cookies 会在下载阶段报 412。先说清楚，别让人对着一个原始错误码猜。
  // 检查本身出错时保留真实错误，不能伪装成「没有 cookies」。
  let loginWarning: string | undefined;
  if (isBilibiliUrl(url)) {
    const hasCookies = await ipc.tools.hasBilibiliCookies();
    if (!hasCookies) {
      throw new AssistantActionError(
        i18n.t("assistantActions.noCookies"),
      );
    }
  }
  const [probe, loggedIn] = await Promise.all([
    probeImport(url),
    // 一拨批量导入里只查一次登录态（一分钟内复用），不是每集一次 nav 请求。
    isBilibiliUrl(url) ? bilibiliLoginStateOnce() : Promise.resolve(null),
  ]);
  const track =
    probe.tracks.find((t) => !t.auto && t.lang.startsWith("zh")) ??
    probe.tracks.find((t) => t.lang === "ai-zh") ??
    probe.tracks[0];
  // 有字幕就立刻跑流水线：ASR 阶段会走字幕分支跳过语音识别，用户不必再手动点一次
  // 「开始处理」。没字幕时按设置「导入后立刻处理」（默认开）。
  // 没字幕要靠语音识别，识别没配好也不自动开始（免得多一条失败）。
  const autoProcess =
    !!track ||
    ((await ipc.settings.get("auto_process_imports").catch(() => null)) !== "false" &&
      (await ipc.pipeline.asrReady().catch(() => true)));
  // 登录态失效时多半拿不到字幕。不拦导入（和导入对话框一致），但要把真实原因说出来，
  // 不能让用户以为这个视频没有 AI 字幕。说法照实际结果来：公开的 CC 字幕没登录也拿得到，
  // 那就用的是字幕、不必提醒；没拿到字幕时，按会不会自动处理说「正在转写」或「可以去开始」。
  if (loggedIn === false && !track) {
    loginWarning = i18n.t(
      autoProcess ? "assistantActions.cookieExpiredProcessing" : "assistantActions.cookieExpired",
    );
  }
  // 纠错偏好取全局设置（未设置视为开，与流水线一致）；不带字幕时不写偏好。
  const autocorrect = track
    ? (await ipc.settings.get("subtitle_autocorrect").catch(() => null)) !== "false"
    : undefined;

  const video = await ipc.tools.importBilibili(
    courseId,
    url,
    probe.qualities[0],
    track?.lang,
    autocorrect,
  );
  resume.onImported?.(video.id);

  if (autoProcess) await processImportedVideo(video.id);
  return loginWarning;
}

/** 不下载，取 B 站字幕建一讲在线看的（和「B 站在线学习」同一条路，建好就开始处理）。 */
async function importSubtitles(courseId: string, link: string): Promise<string | undefined> {
  const url = await resolveBilibiliLink(link);
  if (!url) throw new AssistantActionError(i18n.t("bilibiliOnline.invalidLink"));
  const { status } = await createOnlineLecture(courseId, { url, title: "", single: true });
  if (status === "needLogin") throw new AssistantActionError(i18n.t("assistantActions.subtitleNeedsLogin"));
  if (status === "noSubtitle") {
    throw new AssistantActionError(
      i18n.t(isMobile() ? "onlineLecture.noSubtitleMobile" : "onlineLecture.noSubtitle"),
    );
  }
  return status === "exists" ? i18n.t("bilibiliOnline.exists") : undefined;
}

/** 已写进 Obsidian 的提案 → 撤销所需的信息。按提案对象记，卡片「已生效」后据此给「撤销」。 */
const obsidianUndos = new WeakMap<object, ObsidianUndo>();

async function execute(
  action: Proposal,
  subtitleOnly: boolean,
  importResume?: ImportResume,
): Promise<string | undefined> {
  switch (action.kind) {
    case "propose_rename":
      await ipc.videos.updateTitle(action.video_id, action.new_title);
      return;
    case "propose_delete":
      await ipc.videos.delete(action.video_id);
      return;
    case "propose_setting":
      await ipc.settings.set(action.key, action.value);
      return;
    case "propose_import":
      if (!action.course_id) throw new Error(i18n.t("assistantActions.noCourseId"));
      // 已经下载好、只差处理的，接着处理那一个。
      if (subtitleOnly && !importResume?.importedVideoId && canStudyOnline(action.url)) {
        return importSubtitles(action.course_id, action.url);
      }
      return importWithSubtitles(action.course_id, action.url, importResume);
    case "propose_create_course":
      await ipc.courses.create(action.name, action.root_path);
      return;
    case "propose_rename_course":
      await ipc.courses.rename(action.course_id, action.new_name);
      return;
    case "propose_create_note":
      await notesCoordinator.appendAnswer(action.video_id, action.markdown);
      return;
    case "propose_obsidian_edit":
      try {
        const result = await ipc.obsidian.applyEdit({
          path: action.path,
          operation: action.operation,
          heading: action.heading ?? null,
          content: action.content,
          baseHash: action.base_hash ?? null,
        });
        if (result?.undo) obsidianUndos.set(action, result.undo);
      } catch (error) {
        // 读取之后笔记被别处改过：后端报 `conflict`，让助手重新读取再改。
        if (isAppError(error, "conflict")) {
          throw new StaleAssistantActionError(error.message);
        }
        throw error;
      }
      return;
    case "propose_create_card":
      await ipc.srs.addCard(
        action.video_id,
        "assistant",
        action.front,
        action.back,
        action.at_ms ?? null,
      );
      return;
    case "propose_remember":
      await ipc.assistant.memories.save({
        id: action.replaces ?? null,
        content: action.content,
        origin: "assistant",
        // 改一条时也照卡上的范围写：不传就成了所有课程、一直有效。
        courseId: action.course_id ?? null,
        expiresOn: action.expires_on ?? null,
      });
      return;
    case "propose_forget":
      await ipc.assistant.memories.remove(action.id);
      return;
  }
}

/**
 * 确认卡可能在界面里放很久，期间用户手工修改或云同步都可能改变目标。
 * 先把本批次涉及的对象统一读一遍，任何一项过期都不执行，避免半批成功后才发现认错对象。
 */
async function assertActionsFresh(actions: Proposal[]) {
  const needsCourses = actions.some(
    (action) =>
      action.kind === "propose_import" ||
      action.kind === "propose_create_course" ||
      action.kind === "propose_rename_course",
  );
  const courses = needsCourses ? await ipc.courses.list() : [];
  const videosByCourse = new Map<string, Awaited<ReturnType<typeof ipc.videos.list>>>();
  const settings = new Map<string, string | null>();

  const stale = (action: Proposal): never => {
    throw new StaleAssistantActionError(
      i18n.t("assistantActions.staleTarget", { target: describe(action).primary }),
    );
  };

  for (const action of actions) {
    if (action.kind === "propose_rename" || action.kind === "propose_delete") {
      // course_id 是新后端提供的稳定定位；旧后端的卡仍按原协议执行，避免热更新时全部失效。
      if (!action.course_id) continue;
      let videos = videosByCourse.get(action.course_id);
      if (!videos) {
        videos = await ipc.videos.list(action.course_id);
        videosByCourse.set(action.course_id, videos);
      }
      const current = videos.find((video) => video.id === action.video_id);
      if (!current) {
        stale(action);
        continue;
      }
      const expected =
        action.kind === "propose_rename" ? action.current_title : action.title;
      const alreadyApplied =
        action.kind === "propose_rename" && current.title === action.new_title;
      if (!alreadyApplied && current.title !== expected) stale(action);
      continue;
    }

    if (action.kind === "propose_setting") {
      let current = settings.get(action.key);
      if (!settings.has(action.key)) {
        current = await ipc.settings.get(action.key);
        settings.set(action.key, current);
      }
      const expected = action.current ?? null;
      if (current !== expected && current !== action.value) stale(action);
      continue;
    }

    if (action.kind === "propose_rename_course") {
      const current = courses.find((course) => course.id === action.course_id);
      if (!current || (current.name !== action.current_name && current.name !== action.new_name)) {
        stale(action);
      }
      continue;
    }

    if (action.kind === "propose_import") {
      const current = courses.find((course) => course.id === action.course_id);
      if (!current) stale(action);
      continue;
    }

    if (action.kind === "propose_create_course") {
      const root = await ipc.settings.get("default_storage_root");
      if (root !== action.root_path || courses.some((course) => course.name === action.name)) {
        stale(action);
      }
    }
  }
}

type ImportProposal = Extract<Proposal, { kind: "propose_import" }>;

/**
 * 模型给的标题是否真的能当标题用。
 *
 * `import_video` 的 title 是可选参数：用户只丢一个链接过来时，模型手里并没有标题。
 * 旧后端会拿链接顶上，于是确认卡把同一个链接显示两遍，看起来就像「没显示标题」。
 * 空串、以及把这条链接又写了一遍的，都按「还没标题」处理，交给下面按链接识别。
 */
function importTitleOf(action: ImportProposal): string | undefined {
  const title = action.title?.trim();
  if (!title || titleRepeatsUrl(title, action.url)) return undefined;
  return title;
}

/** 提案怎么显示：对象、补充信息和所属课程。单张卡和批量卡共用，保持一致。 */
function describe(
  action: Proposal,
  resolvedImportTitle?: string,
): { primary: string; secondary?: string; context?: string } {
  switch (action.kind) {
    case "propose_rename":
      return {
        primary: displayTitle(action.new_title),
        secondary: displayTitle(action.current_title),
        context: action.course_name
          ? i18n.t("assistantActions.courseContext", { course: action.course_name })
          : undefined,
      };
    case "propose_delete":
      return {
        primary: displayTitle(action.title),
        context: action.course_name
          ? i18n.t("assistantActions.courseContext", { course: action.course_name })
          : undefined,
      };
    case "propose_setting":
      return {
        primary: action.label,
        secondary: i18n.t("assistantActions.settingChange", { current: action.current ?? i18n.t("assistantActions.notSet"), value: action.value }),
      };
    case "propose_import": {
      // 有真标题就显示标题，链接退成副行；没有标题时链接只出现一次，
      // 不再让同一个字符串同时占标题位和链接位。
      const title = resolvedImportTitle ?? importTitleOf(action);
      return {
        primary: title ?? action.url,
        secondary: title && title !== action.url ? action.url : undefined,
        context: action.course_name
          ? i18n.t("assistantActions.importCourseContext", { course: action.course_name })
          : undefined,
      };
    }
    case "propose_create_course":
      return { primary: action.name, secondary: i18n.t("assistantActions.createAt", { path: action.root_path }) };
    case "propose_rename_course":
      return { primary: action.new_name, secondary: action.current_name };
    case "propose_create_note":
      return {
        primary: action.topic,
        secondary: i18n.t("assistantActions.noteIntoVideo", { title: displayTitle(action.video_title) }),
      };
    case "propose_create_card":
      return {
        primary: action.front,
        secondary: action.back,
        context:
          action.at_ms != null
            ? i18n.t("assistantActions.cardSource", {
                title: displayTitle(action.video_title),
                time: formatMs(action.at_ms),
              })
            : i18n.t("assistantActions.cardVideo", { title: displayTitle(action.video_title) }),
      };
    case "propose_remember": {
      const where = action.course_name
        ? i18n.t("assistantActions.memoryCourse", { name: action.course_name })
        : i18n.t("assistantActions.memoryContext");
      return {
        primary: action.content,
        secondary: action.previous
          ? i18n.t("assistantActions.memoryPrevious", { previous: action.previous })
          : undefined,
        context: action.expires_on
          ? i18n.t("assistantActions.memoryUntil", {
              day: formatDay(action.expires_on, Date.now(), i18n.language),
              where,
            })
          : where,
      };
    }
    case "propose_forget":
      return { primary: action.content, context: i18n.t("assistantActions.memoryContext") };
    case "propose_obsidian_edit": {
      const operation = i18n.t(`assistantActions.obsidianOp.${action.operation}`, {
        defaultValue: action.operation,
      });
      return {
        primary: action.path,
        secondary: action.heading
          ? i18n.t("assistantActions.obsidianSection", {
              operation,
              heading: action.heading,
            })
          : operation,
        context: i18n.t("assistantActions.obsidianVault", {
          server: action.vault_name,
        }),
      };
    }
  }
}

const META: Record<
  Proposal["kind"],
  { titleKey: string; confirmKey: string; danger?: boolean }
> = {
  propose_rename: { titleKey: "assistantActions.renameTitle", confirmKey: "assistantActions.renameConfirm" },
  propose_delete: {
    
    titleKey: "assistantActions.deleteTitle",
    confirmKey: "assistantActions.deleteConfirm",
    danger: true,
  },
  propose_setting: {
    
    titleKey: "assistantActions.settingTitle",
    confirmKey: "assistantActions.settingConfirm",
  },
  propose_import: {
    
    titleKey: "assistantActions.importTitle",
    confirmKey: "assistantActions.importConfirm",
  },
  propose_create_course: {
    
    titleKey: "assistantActions.createTitle",
    confirmKey: "assistantActions.createConfirm",
  },
  propose_rename_course: {
    
    titleKey: "assistantActions.courseRenameTitle",
    confirmKey: "assistantActions.courseRenameConfirm",
  },
  propose_create_note: {
    
    titleKey: "assistantActions.noteTitle",
    confirmKey: "assistantActions.noteConfirm",
  },
  propose_create_card: {
    
    titleKey: "assistantActions.cardTitle",
    confirmKey: "assistantActions.cardConfirm",
  },
  propose_obsidian_edit: {
    
    titleKey: "assistantActions.obsidianTitle",
    confirmKey: "assistantActions.obsidianConfirm",
  },
  propose_remember: {
    
    titleKey: "assistantActions.rememberTitle",
    confirmKey: "assistantActions.rememberConfirm",
  },
  propose_forget: {
    
    titleKey: "assistantActions.forgetTitle",
    confirmKey: "assistantActions.forgetConfirm",
    danger: true,
  },
};

function formatMs(ms: number | null | undefined) {
  // 和进度条同一套写法：超过一小时写 hh:mm:ss。
  return formatClockMs(ms ?? 0);
}

/** Obsidian 确认卡的标题：操作和小节名直接写进标题，不再单独占一行。 */
function obsidianTitle(action: Extract<AssistantAction, { kind: "propose_obsidian_edit" }>) {
  if (action.operation === "create") {
    return i18n.t("assistantActions.obsidianCreateTitle");
  }
  const heading = action.heading?.trim();
  if (!heading) return i18n.t("assistantActions.obsidianTitle");
  const key =
    action.operation === "replace"
      ? "obsidianReplaceTitle"
      : action.operation === "append"
        ? "obsidianAppendTitle"
        : "obsidianPrependTitle";
  return i18n.t(`assistantActions.${key}`, { heading });
}

/**
 * 卡片里只留两行摘要：去掉 Markdown / 表格 / 图片语法后取前 140 字。
 * 完整内容点确认后原样写入，不在卡片里铺开。
 */
function obsidianExcerpt(markdown: string, max = 140) {
  const text = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/\[(\d{1,3}:\d{2}(?::\d{2})?|[pP]\.\s?\d{1,4})\]/g, "$1")
    .replace(/[|*_`~]/g, " ")
    .replace(/-{3,}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * 写进 Obsidian 之后的「撤销」：把那一节换回改前的样子。写完之后笔记又被改过时后端会拒绝，
 * 原因原样说出来（让用户去 Obsidian 里手动改回）。新建的笔记没有撤销。
 */
function ObsidianUndoButton({
  action,
}: {
  action: Extract<AssistantAction, { kind: "propose_obsidian_edit" }>;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<"idle" | "running" | "undone">("idle");
  const [error, setError] = useState<string | null>(null);
  const undo = obsidianUndos.get(action);
  if (!undo) return null;
  if (state === "undone") {
    return <span className="ml-2 text-[var(--text-muted)]">{t("assistantActions.obsidianUndone")}</span>;
  }
  return (
    <>
      <button
        type="button"
        disabled={state === "running"}
        onClick={async () => {
          setState("running");
          setError(null);
          try {
            await ipc.obsidian.undoEdit(undo);
            setState("undone");
          } catch (e) {
            setState("idle");
            setError(displayActionError(e));
          }
        }}
        className="ca-hit-expand relative ml-2 rounded-[var(--r-xs)] px-1 text-[var(--text-muted)] underline decoration-[var(--border-strong)] underline-offset-2 hover:text-[var(--text-strong)] disabled:opacity-50"
      >
        {state === "running" ? t("assistantActions.obsidianUndoing") : t("assistantActions.obsidianUndo")}
      </button>
      {error && (
        <span role="alert" className="ml-2 text-[var(--status-err)]">
          {error}
        </span>
      )}
    </>
  );
}

/**
 * 「看改动」：点开后按行列出这一节改前 / 改后（新建就是整篇新内容）。
 * 加的行、删的行各带 + / − 记号和文字说明，颜色只是辅助。
 */
function ObsidianChanges({
  action,
}: {
  action: Extract<AssistantAction, { kind: "propose_obsidian_edit" }>;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const lines = useMemo(
    () =>
      open
        ? lineDiff(
            action.previous ?? "",
            sectionAfter(action.previous ?? "", action.operation, action.content),
          )
        : [],
    [open, action.previous, action.operation, action.content],
  );
  const added = lines.filter((line) => line.kind === "add").length;
  const removed = lines.filter((line) => line.kind === "del").length;
  return (
    <div className="mt-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="ca-hit-expand relative inline-flex items-center gap-1 rounded-[var(--r-xs)] text-[length:var(--fs-xs)] text-[var(--text-muted)] hover:text-[var(--text-strong)]"
      >
        <ChevronRight
          aria-hidden="true"
          className={`h-3 w-3 transition-transform ${open ? "rotate-90" : ""}`}
        />
        {open ? t("assistantActions.obsidianHideChanges") : t("assistantActions.obsidianShowChanges")}
        {open && (
          <span className="font-[family-name:var(--font-mono)] text-[length:var(--fs-2xs)] text-[var(--text-faint)]">
            +{added} −{removed}
          </span>
        )}
      </button>
      {open && (
        <div
          role="region"
          aria-label={t("assistantActions.obsidianChangesLabel")}
          className="mt-1.5 max-h-60 overflow-auto rounded-[var(--r-sm)] border border-[var(--border-faint)] bg-[var(--surface-panel)] py-1 font-[family-name:var(--font-mono)] text-[length:var(--fs-xs)] leading-[18px]"
        >
          {lines.map((line, index) => (
            <div
              key={index}
              className={`flex gap-2 whitespace-pre-wrap break-all px-2 ${
                line.kind === "add"
                  ? "bg-[var(--status-ok-bg)] text-[var(--text-strong)]"
                  : line.kind === "del"
                    ? "bg-[var(--status-err-bg)] text-[var(--text-muted)] line-through decoration-[var(--status-err)]"
                    : "text-[var(--text-muted)]"
              }`}
            >
              <span
                aria-label={
                  line.kind === "add"
                    ? t("assistantActions.diffAdded")
                    : line.kind === "del"
                      ? t("assistantActions.diffRemoved")
                      : undefined
                }
                className="w-3 flex-none select-none text-center text-[var(--text-faint)]"
              >
                {line.kind === "add" ? "+" : line.kind === "del" ? "−" : ""}
              </span>
              <span className="min-w-0 flex-1">{line.text || " "}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 一组同类提案的确认卡。一项时就是普通一张，多项时合成一张。
 *
 * 为什么必须合并：让人为一次「批量改名」点十下确认，等于把确认训练成一件要赶紧跳过的事，
 * 那就再也拦不住真正该拦的那一次了。
 *
 * 但每一项仍能单独剔除——批量里错一两个是常态，不该逼着人要么全接受要么全放弃。
 */
function ProposalGroup({
  actions,
  onDone,
  onOutcome,
  executionLocked,
  onExecutionStart,
  onExecutionEnd,
  onApplied,
}: {
  actions: Proposal[];
  onDone: () => void;
  onOutcome?: (outcome: AssistantActionOutcome) => void;
  executionLocked?: boolean;
  onExecutionStart?: (actions: Proposal[]) => boolean;
  onExecutionEnd?: () => void;
  onApplied?: (action: Proposal) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [skipped, setSkipped] = useState<Set<number>>(new Set());
  const [completed, setCompleted] = useState<Set<number>>(new Set());
  const [status, setStatus] = useState<Status>("pending");
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const importCheckpoints = useRef<Map<number, string>>(new Map());
  const completionRef = useRef<HTMLDivElement>(null);
  const stopRequestedRef = useRef(false);
  const [stopRequested, setStopRequested] = useState(false);

  const meta = META[actions[0].kind];
  const title = t(meta.titleKey);
  const confirmLabel = t(meta.confirmKey);
  const chosen = actions.map((action, i) => ({ action, i })).filter(({ i }) => !skipped.has(i));
  const remaining = chosen.filter(({ i }) => !completed.has(i));
  const batch = actions.length > 1;
  // B 站视频可以不下载、只要字幕；手机上下载不了，一律这样。
  const [subtitleOnly, setSubtitleOnly] = useState(() =>
    actions.some((action) => action.kind === "propose_import" && action.subtitle_only),
  );
  const offerSubtitleOnly = remaining.some(
    ({ action }) => action.kind === "propose_import" && canStudyOnline(action.url),
  );
  const missingImportCourse = remaining.some(
    ({ action }) => action.kind === "propose_import" && !action.course_id,
  );

  // 模型没给标题的导入卡，按链接自己认一次。认出来的标题就是下载时 yt-dlp 会写进库的
  // 那个标题，用户才能在点「确认导入」之前核对「是不是 p=25 那一节」。
  const [importTitles, setImportTitles] = useState<Record<string, string>>({});
  const [failedImportTitles, setFailedImportTitles] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const untitledImportUrls = actions
    .flatMap((action) =>
      action.kind === "propose_import" && !importTitleOf(action) ? [action.url] : [],
    )
    .join("\n");

  useEffect(() => {
    if (!untitledImportUrls) return;
    let cancelled = false;
    // 卡片关掉 / 换了一批链接：还在排队的识别直接撤掉，别占着全局的两个名额。
    const controller = new AbortController();
    const timers: number[] = [];
    for (const url of new Set(untitledImportUrls.split("\n"))) {
      // 认不出来不是导入失败：退回只显示链接，确认按钮照常可用。
      let settled = false;
      const settle = (apply: () => void) => {
        if (cancelled || settled) return;
        settled = true;
        apply();
      };
      const giveUp = () =>
        settle(() => {
          setFailedImportTitles((prev) =>
            prev.has(url) ? prev : new Set(prev).add(url),
          );
        });
      probeImport(url, {
        signal: controller.signal,
        // 等待上限从真正开始识别时算：排队等名额的时间不算，否则排在后面的链接
        // 还没轮到就被判成超时。
        onStart: () => {
          if (!cancelled) timers.push(window.setTimeout(giveUp, TITLE_TIMEOUT_MS));
        },
      })
        .then((probe) => {
          const resolved = probe.title?.trim();
          if (!resolved || titleRepeatsUrl(resolved, url)) {
            giveUp();
            return;
          }
          settle(() => {
            setImportTitles((prev) =>
              prev[url] === resolved ? prev : { ...prev, [url]: resolved },
            );
          });
        })
        .catch(giveUp);
    }
    return () => {
      cancelled = true;
      controller.abort();
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [untitledImportUrls]);

  const labelOf = (action: Proposal) =>
    describe(
      action,
      action.kind === "propose_import" ? importTitles[action.url] : undefined,
    ).primary;

  useEffect(() => {
    if (status === "done") completionRef.current?.focus();
  }, [status]);

  async function confirm() {
    if (
      status === "running" ||
      status === "stale" ||
      executionLocked ||
      remaining.length === 0 ||
      missingImportCourse
    ) {
      return;
    }
    const actionSnapshot = remaining.map(({ action }) => action);
    if (onExecutionStart && !onExecutionStart(actionSnapshot)) return;
    setStatus("running");
    setError("");
    setWarning("");
    stopRequestedRef.current = false;
    setStopRequested(false);
    try {
      await executeRemaining(actionSnapshot);
    } finally {
      onExecutionEnd?.();
    }
  }

  async function executeRemaining(actionSnapshot: Proposal[]) {
    try {
      await assertActionsFresh(remaining.map(({ action }) => action));
    } catch (e) {
      const message = displayActionError(e);
      setError(message);
      const stale = e instanceof StaleAssistantActionError;
      setStatus(stale ? "stale" : "failed");
      onOutcome?.({
        resolvedActions: stale ? remaining.map(({ action }) => action) : [],
        finishedActions: actionSnapshot,
        resultMessages: [t("assistantActions.executionError", { error: message })],
      });
      return;
    }
    const succeeded: number[] = [];
    const failures: { message: string }[] = [];
    const notices: string[] = [];
    let shouldRefresh = false;
    let interrupted = false;
    for (const { action, i } of remaining) {
      if (stopRequestedRef.current) {
        interrupted = true;
        break;
      }
      try {
        const notice = await execute(action, subtitleOnly || isMobile(), {
          importedVideoId: importCheckpoints.current.get(i),
          onImported: (videoId) => {
            importCheckpoints.current.set(i, videoId);
            shouldRefresh = true;
          },
        });
        if (notice) notices.push(notice);
        // 后端动作已经成功，外层同步界面失败不能把它伪装成可重试的执行失败。
        try {
          onApplied?.(action);
        } catch {
          // 查询失效仍会尽量把界面拉回真实状态。
        }
        succeeded.push(i);
        shouldRefresh = true;
      } catch (e) {
        failures.push({
          message: `${labelOf(action)}（${displayActionError(e)}）`,
        });
      }
    }
    const resultMessages: string[] = [];
    if (succeeded.length > 0) {
      setCompleted((prev) => new Set([...prev, ...succeeded]));
      resultMessages.push(
        t("assistantActions.completeResult", {
          title,
          details: succeeded.map((index) => labelOf(actions[index])).join(t("common.listSep")),
        }),
      );
    }
    const completedAfter = new Set([...completed, ...succeeded]);
    const unfinishedAfter = chosen.filter(({ i }) => !completedAfter.has(i));
    if (interrupted) {
      notices.push(t("assistantActions.stoppedResult", { count: unfinishedAfter.length }));
      resultMessages.push(
        t("assistantActions.canceledResult", {
          title,
          details: unfinishedAfter.map(({ action }) => labelOf(action)).join(t("common.listSep")),
        }),
      );
    } else if (failures.length > 0) {
      // 批量里失败几项时必须说清是哪几项。只报一条错，用户无从知道该重做什么。
      const failureMessage = t("assistantActions.executionError", {
        error: failures.map(({ message }) => message).join(t("common.clauseSep")),
      });
      resultMessages.push(failureMessage);
      setError(
        t("assistantActions.partialResult", {
          succeeded: succeeded.length,
          failed: failures.length,
          details: failures.map(({ message }) => message).join(t("common.clauseSep")),
        }),
      );
    }
    onOutcome?.({
      resolvedActions: succeeded.map((index) => actions[index]),
      finishedActions: actionSnapshot,
      resultMessages,
    });
    if (shouldRefresh) {
      try {
        await refreshAfter(actions[0], queryClient);
      } catch {
        // 动作已经落库，刷新失败不能把它伪装成「执行失败」再让用户重做一次。
        notices.push(t("assistantActions.refreshFailed"));
      }
    }
    // 批量导入时同一句提醒（比如登录态失效）每集都会给一次，只留一条。
    if (notices.length > 0) setWarning([...new Set(notices)].join("\n"));
    if (interrupted) {
      setStatus("paused");
    } else if (failures.length === 0) {
      setStatus("done");
    } else {
      setStatus("failed");
    }
  }

  function stopRemaining() {
    stopRequestedRef.current = true;
    setStopRequested(true);
  }

  function dismiss() {
    onOutcome?.({
      resolvedActions: remaining.map(({ action }) => action),
      finishedActions: [],
      resultMessages: [
        t("assistantActions.canceledResult", {
          title,
          details: remaining.map(({ action }) => labelOf(action)).join(t("common.listSep")),
        }),
      ],
    });
    onDone();
  }

  function skip(index: number, action: Proposal) {
    if (completed.has(index)) return;
    setSkipped((prev) => new Set(prev).add(index));
    onOutcome?.({
      resolvedActions: [action],
      finishedActions: [],
      resultMessages: [
        t("assistantActions.canceledResult", { title, details: labelOf(action) }),
      ],
    });
  }

  if (chosen.length === 0) return null;

  const first = actions[0];
  const obsidianFirst = first.kind === "propose_obsidian_edit" ? first : null;
  const obsidianCard = obsidianFirst !== null;
  const obsidianTitleText =
    obsidianFirst && !batch ? obsidianTitle(obsidianFirst) : title;
  const contexts = new Set(chosen.map(({ action }) => describe(action).context));
  const sharedContext =
    batch && !obsidianCard && first.kind !== "propose_create_card" && contexts.size === 1
      ? [...contexts][0]
      : undefined;
  const excerpt =
    obsidianFirst && !batch ? obsidianExcerpt(obsidianFirst.content) : null;

  return (
    <div
      className="rounded-[var(--r-lg)] border border-[var(--border-faint)] bg-[var(--surface-card)] p-3 text-xs shadow-[var(--shadow-card)]"
    >
      <div className="mb-2">
        <div className="flex items-baseline justify-between gap-2">
          <h4 className="font-[family-name:var(--font-display)] text-[length:var(--fs-md)] font-medium leading-[22px] tracking-[-0.01em] text-[var(--text-strong)]">
            {obsidianTitleText}
          </h4>
          {batch && (
            <span className="flex-none font-[family-name:var(--font-app)] text-[length:var(--fs-2xs)] leading-4 text-[var(--text-faint)]">
              {t("assistantActions.items", { count: chosen.length })}
            </span>
          )}
        </div>
        {/* 一批都在同一门课里：课程只在标题下写一次，不每行重复。 */}
        {sharedContext && <p className="ca-t-2xs text-[var(--text-faint)] [overflow-wrap:anywhere]">{sharedContext}</p>}
      </div>

      <ul className="mb-2.5 divide-y divide-[var(--border-faint)] [&>li]:py-2 [&>li:first-child]:pt-0 [&>li:last-child]:pb-0">
        {chosen.map(({ action, i }) => {
          const resolvedTitle =
            action.kind === "propose_import" ? importTitles[action.url] : undefined;
          const { primary, secondary, context } = describe(action, resolvedTitle);
          // 标题识别中：链接先占副行，标题位给一句进度；识别失败就退回只显示链接。
          const resolvingTitle =
            action.kind === "propose_import" &&
            !importTitleOf(action) &&
            !resolvedTitle &&
            !failedImportTitles.has(action.url) &&
            status !== "done";
          const shownPrimary = resolvingTitle
            ? t("assistantActions.importTitleResolving")
            : primary;
          const shownSecondary = resolvingTitle ? action.url : secondary;
          const struck =
            action.kind === "propose_rename" || action.kind === "propose_rename_course";
          return (
            <li key={i} className="flex items-start gap-1.5">
              {action.kind === "propose_obsidian_edit" ? (
                <div className="min-w-0 flex-1">
                  <p className="break-all font-mono text-[length:var(--fs-xs)] leading-[18px] text-[var(--text-strong)]">
                    {action.path}
                  </p>
                  {excerpt && (
                    <p className="mt-1 line-clamp-2 font-[family-name:var(--font-reading)] text-[length:var(--fs-sm)] leading-5 text-[var(--text-muted)]">
                      {excerpt}
                    </p>
                  )}
                  {!batch && <ObsidianChanges action={action} />}
                </div>
              ) : action.kind === "propose_create_card" ? (
                // 复习卡按卡片自己的读法排：先题面，再答案，出处垫底。改名那套「旧 → 新」的
                // 上下顺序放在这里会变成先看答案再看题。
                <div className="min-w-0 flex-1">
                  <p className="break-words text-[length:var(--fs-sm)] font-medium leading-5 text-[var(--text-strong)]">{primary}</p>
                  <p className="break-words text-[length:var(--fs-sm)] leading-5 text-[var(--text-normal)]">{secondary}</p>
                  {context && (
                    <p className="break-words ca-t-2xs text-[var(--text-faint)]">{context}</p>
                  )}
                </div>
              ) : (
                // 改名照「旧 → 新」的先后；别的先写对象，再写补充（链接、路径、改成什么）。
                <div className="min-w-0 flex-1 leading-[18px] [overflow-wrap:anywhere]">
                  {struck && shownSecondary && (
                    <p className="text-[var(--text-muted)] line-through">{shownSecondary}</p>
                  )}
                  <p className="text-[length:var(--fs-sm)] leading-5 text-[var(--text-strong)]">{shownPrimary}</p>
                  {!struck && shownSecondary && <p className="text-[var(--text-muted)]">{shownSecondary}</p>}
                  {context && context !== sharedContext && (
                    <p className="ca-t-2xs text-[var(--text-faint)]">{context}</p>
                  )}
                </div>
              )}
              {(!obsidianCard || batch) && completed.has(i) && (
                <span className="flex flex-none items-center gap-1 text-[var(--status-ok)]">
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  {t("assistantActions.completed")}
                </span>
              )}
              {batch && !completed.has(i) && (status === "pending" || status === "paused") && (
                <button
                  type="button"
                  aria-label={t("assistantActions.skip", { name: labelOf(action) })}
                  onClick={() => skip(i, action)}
                  className="ca-touch-44 flex-none rounded p-0.5 text-[var(--text-faint)] transition hover:text-[var(--text-strong)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </li>
          );
        })}
      </ul>

      {actions[0].kind === "propose_create_note" && (
        <div className="mb-2 max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card)] p-2 text-xs leading-relaxed text-[var(--text-muted)]">
          {actions[0].markdown}
        </div>
      )}

      {actions[0].kind === "propose_delete" && (
        <p className="mb-2 text-[var(--text-muted)]">{t("assistantActions.recycleBinNote")}</p>
      )}
      {offerSubtitleOnly && isMobile() && (
        <p className="mb-2 text-[var(--text-muted)]">{t("onlineLecture.subtitleOnlyShort")}</p>
      )}
      {offerSubtitleOnly && !isMobile() && (
        <label className="mb-1.5 flex min-h-7 w-fit items-center gap-2 text-[var(--text-normal)]">
          <input
            type="checkbox"
            checked={subtitleOnly}
            disabled={status === "running" || executionLocked}
            onChange={(event) => setSubtitleOnly(event.target.checked)}
            className="h-3.5 w-3.5 accent-[var(--accent-text)]"
          />
          {t("onlineLecture.subtitleOnly")}
        </label>
      )}
      {missingImportCourse && (
        <p className="mb-2 flex items-center gap-1 text-[var(--status-err)]">
          <AlertTriangle className="h-3.5 w-3.5" />
          {t("assistantActions.noCourseSelected")}
        </p>
      )}

      {status === "done" ? (
        <div
          ref={completionRef}
          tabIndex={-1}
          className="flex items-center gap-1 text-[var(--status-ok)] outline-none"
        >
          <Check className="h-3.5 w-3.5" />
          {t("assistantActions.applied")}
          {obsidianFirst && !batch && <ObsidianUndoButton action={obsidianFirst} />}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant={meta.danger ? "destructive" : "default"}
            className="ca-touch-44"
            disabled={
              status === "running" ||
              status === "stale" ||
              executionLocked ||
              missingImportCourse
            }
            onClick={confirm}
          >
            {status === "running"
              ? t("assistantActions.executing")
              : status === "stale"
                ? t("assistantActions.staleButton")
              : status === "failed"
                ? t("assistantActions.retryFailed", { count: remaining.length })
                : status === "paused"
                  ? t("assistantActions.continueRemaining", { count: remaining.length })
                  : batch
                    ? t("assistantActions.confirmBatch", { action: confirmLabel, count: chosen.length })
                    : confirmLabel}
          </Button>
          {status === "running" && batch ? (
            <Button
              size="sm"
              variant="ghost"
              className="ca-touch-44"
              disabled={stopRequested}
              onClick={stopRemaining}
            >
              {stopRequested ? t("assistantActions.stopping") : t("assistantActions.stopRemaining")}
            </Button>
          ) : status !== "running" ? (
            <Button size="sm" variant="ghost" onClick={dismiss} className="ca-touch-44">
              {t("assistantActions.cancel")}
            </Button>
          ) : null}
        </div>
      )}
      {error && (
        <p role="alert" className="mt-1.5 text-[var(--status-err)]">
          {t("assistantActions.executionError", { error })}
        </p>
      )}
      {status === "failed" && error && !executionLocked && remaining.length > 0 &&
        remaining.every(({ action }) => action.kind === "propose_import") && (
          <ImportRepair
            key={remaining.map(({ i }) => i).join(",")}
            source={remaining.every(({ action }) => action.kind === "propose_import" && isBilibiliUrl(action.url))
              ? "bilibili" : "remote"}
            error={error}
            retry={confirm}
          />
        )}
      {warning && (
        <p role="status" className="mt-1.5 text-[var(--status-warn)]">
          {warning}
        </p>
      )}
    </div>
  );
}

/** 渲染一轮里的全部动作：相邻的同类提案合并成一张卡，导航与主题各自单独一条。 */
export function AssistantActionList({
  actions,
  onNavigate,
  onOutcome,
  executionLocked,
  onExecutionStart,
  onExecutionEnd,
  onApplied,
}: {
  actions: AssistantAction[];
  onNavigate: (action: AssistantAction) => void;
  onOutcome?: (outcome: AssistantActionOutcome) => void;
  executionLocked?: boolean;
  onExecutionStart?: (actions: AssistantAction[]) => boolean;
  onExecutionEnd?: () => void;
  onApplied?: (action: AssistantAction) => void;
}) {
  const { t } = useTranslation();
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());

  // 按出现顺序分组，相邻同类合并。不重排：助手交代事情是有先后的。
  const groups: { key: string; kind: string; items: AssistantAction[] }[] = [];
  actions.forEach((action, i) => {
    const last = groups[groups.length - 1];
    if (last && action.kind.startsWith("propose_") && last.kind === action.kind) {
      last.items.push(action);
    } else {
      groups.push({ key: `${i}-${action.kind}`, kind: action.kind, items: [action] });
    }
  });

  return (
    <>
      {groups
        .filter((group) => !dismissed.has(group.key))
        .map((group) => {
          const first = group.items[0];
          if (first.kind === "set_theme") {
            const themeLabel = { dark: t("assistantActions.themeDark"), light: t("assistantActions.themeLight"), auto: t("assistantActions.themeAuto") }[first.pref];
            return (
              <p
                key={group.key}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2.5 py-2 text-xs text-[var(--text-muted)]"
              >
                {t("assistantActions.switchedTheme", { label: themeLabel })}
              </p>
            );
          }
          if (first.kind === "open_video" || first.kind === "seek_to") {
            const label =
              first.kind === "open_video"
                ? t("assistantActions.openVideo", { title: displayTitle(first.title) })
                : t("assistantActions.seekTo", { time: formatMs(first.at_ms) });
            return (
              <button
                key={group.key}
                type="button"
                disabled={executionLocked}
                onClick={() => {
                  if (onExecutionStart && !onExecutionStart([first])) return;
                  try {
                    onNavigate(first);
                    onOutcome?.({
                      resolvedActions: [first],
                      finishedActions: [first],
                      resultMessages: [],
                    });
                  } catch (error) {
                    onOutcome?.({
                      resolvedActions: [],
                      finishedActions: [first],
                      resultMessages: [],
                    });
                    throw error;
                  } finally {
                    onExecutionEnd?.();
                  }
                }}
                className="ca-touch-44 block w-fit max-w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2.5 py-1.5 text-left text-xs text-[var(--text-normal)] transition hover:border-[var(--border-strong)] hover:bg-[var(--surface-card-hover)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {label}
              </button>
            );
          }
          return (
            <ProposalGroup
              key={group.key}
              actions={group.items as Proposal[]}
              onDone={() => setDismissed((prev) => new Set(prev).add(group.key))}
              onOutcome={onOutcome}
              executionLocked={executionLocked}
              onExecutionStart={onExecutionStart}
              onExecutionEnd={onExecutionEnd}
              onApplied={onApplied}
            />
          );
        })}
    </>
  );
}
