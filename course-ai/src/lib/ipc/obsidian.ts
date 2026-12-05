import { invoke } from "@tauri-apps/api/core";
import type {
  ObsidianApplyResult,
  ObsidianConfig,
  ObsidianConfigView,
  ObsidianTestResult,
  ObsidianStatus,
  ObsidianUndo,
} from "@/lib/types";

/** Obsidian MCP 设置与确认写入。API Key 走通用凭证接口，永远不回读。 */
export const obsidian = {
  getConfig: (): Promise<ObsidianConfigView> =>
    invoke("cmd_get_obsidian_config"),
  saveConfig: (config: ObsidianConfig): Promise<void> =>
    invoke("cmd_save_obsidian_config", { config }),
  /** 现在连得上吗；连不上时 20 秒内复用上次的结论。 */
  status: (): Promise<ObsidianStatus> => invoke("cmd_obsidian_status"),
  /** 用已保存的配置连一次 MCP，只列工具，不写内容。 */
  test: (): Promise<ObsidianTestResult> => invoke("cmd_test_obsidian"),
  /** 确认卡点击后调用；后端会重新校验写入开关、路径和 base_hash。 */
  applyEdit: (args: {
    path: string;
    operation: "create" | "replace" | "append" | "prepend";
    heading?: string | null;
    content: string;
    baseHash?: string | null;
  }): Promise<ObsidianApplyResult> =>
    invoke("cmd_obsidian_apply_edit", args),
  /** 撤销一次小节修改；写入之后笔记又被改过时后端会拒绝。 */
  undoEdit: (undo: ObsidianUndo): Promise<void> =>
    invoke("cmd_obsidian_undo_edit", {
      path: undo.path,
      heading: undo.heading,
      previous: undo.previous,
      afterHash: undo.after_hash,
    }),
  /** 「发送到 Obsidian」：写这一讲的笔记；已有就只替换 CoursePilot 那一节。 */
  sendNotes: (
    videoId: string,
    contentMarkdown?: string,
  ): Promise<ObsidianSendResult> =>
    invoke("cmd_send_notes_to_obsidian", { videoId, contentMarkdown }),
  /** 课程知识点导出：每个知识点一篇双链笔记 + 知识地图。 */
  exportKnowledge: (
    courseId: string,
  ): Promise<{ dir: string; map_path: string; created: number; updated: number; failed: [string, string][] }> =>
    invoke("cmd_export_knowledge_to_obsidian", { courseId }),
  /** 从这一讲的 Obsidian 笔记导入复习卡（问题::答案 等写法），同一题面不重复加。 */
  importCards: (videoId: string): Promise<{ path: string; added: number; skipped: number }> =>
    invoke("cmd_import_obsidian_cards", { videoId }),
  /** 错题本（所有课程）写进 Obsidian 一篇；再导出只替换 CoursePilot 那一节。 */
  exportMistakes: (): Promise<{ path: string; created: boolean; images_dropped: boolean }> =>
    invoke("cmd_export_mistakes_to_obsidian"),
  /** 今天的学习记录写进 Obsidian 日记。auto = 后台定时调用（没开「每天写进日记」时什么都不做）。 */
  writeDailyLog: (auto: boolean): Promise<{ path: string; written: boolean }> =>
    invoke("cmd_write_daily_log", { auto }),
  /** 文稿划选「存到 Obsidian」：这一句追加到这一讲那篇的「摘录」一节。 */
  saveClip: (
    videoId: string,
    text: string,
    startMs: number | null,
  ): Promise<{ path: string; created: boolean; images_dropped: boolean }> =>
    invoke("cmd_save_clip_to_obsidian", { videoId, text, startMs }),
  /** 打开笔记时比一比：Obsidian 那一节改过没有（没发送过、连不上都返回「没变」）。 */
  noteSyncStatus: (videoId: string, contentMarkdown: string): Promise<ObsidianNoteSyncStatus> =>
    invoke("cmd_obsidian_note_sync_status", { videoId, contentMarkdown }),
  /** 拉回来或选「不用」之后，以两边此刻为新起点。 */
  noteMarkSynced: (videoId: string, contentMarkdown: string): Promise<void> =>
    invoke("cmd_obsidian_note_mark_synced", { videoId, contentMarkdown }),
  /** 脑图导出成 Obsidian 白板（.canvas），和这一讲的笔记放在同一目录。 */
  exportMindmapCanvas: (videoId: string): Promise<{ path: string; replaced: boolean; nodes: number }> =>
    invoke("cmd_export_mindmap_canvas", { videoId }),
  setToken: (value: string): Promise<void> =>
    invoke("cmd_set_secret", { name: "obsidian_token", value }),
  hasToken: (): Promise<boolean> =>
    invoke("cmd_has_secret", { name: "obsidian_token" }),
};

/** 「发送到 Obsidian」的结果。 */
export interface ObsidianSendResult {
  path: string;
  created: boolean;
  images_dropped: boolean;
  /** 当附件写进 vault 的图片张数。 */
  attachments?: number;
  /** 带过去的课件页数。 */
  slides?: number;
  /** 有图片或课件页，但设置里没填 vault 文件夹。 */
  needs_vault?: boolean;
}

/** 这一讲的笔记和 Obsidian 那篇比较的结果。 */
export interface ObsidianNoteSyncStatus {
  linked: boolean;
  path: string | null;
  obsidian_changed: boolean;
  local_changed: boolean;
  /** Obsidian 改过时：那一节还原成本机笔记写法的 Markdown。 */
  obsidian_markdown: string | null;
  missing: boolean;
}
