import { invoke } from "@tauri-apps/api/core";
import type {
  ObsidianApplyResult,
  ObsidianConfig,
  ObsidianConfigView,
  ObsidianTestResult,
} from "@/lib/types";

/** Obsidian MCP 设置与确认写入。API Key 走通用凭证接口，永远不回读。 */
export const obsidian = {
  getConfig: (): Promise<ObsidianConfigView> =>
    invoke("cmd_get_obsidian_config"),
  saveConfig: (config: ObsidianConfig): Promise<void> =>
    invoke("cmd_save_obsidian_config", { config }),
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
  setToken: (value: string): Promise<void> =>
    invoke("cmd_set_secret", { name: "obsidian_token", value }),
  hasToken: (): Promise<boolean> =>
    invoke("cmd_has_secret", { name: "obsidian_token" }),
};
