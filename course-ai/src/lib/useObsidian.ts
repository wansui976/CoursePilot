import { useQuery } from "@tanstack/react-query";
import { ipc } from "@/lib/ipc";
import { isMobile } from "@/lib/platform";

/** 读 Obsidian 配置用的查询键：设置页保存后让它失效，各处入口跟着出现 / 消失。 */
export const OBSIDIAN_CONFIG_KEY = ["obsidian-config"] as const;

/**
 * Obsidian 集成开着、并且允许写入吗：笔记导出菜单「发送到 Obsidian」、文稿划选「存到 Obsidian」
 * 这类入口据此决定出不出现。手机上一律不出现（连不到电脑上的 Obsidian）。
 */
export function useObsidianWritable(): boolean {
  const mobile = isMobile();
  const { data } = useQuery({
    queryKey: OBSIDIAN_CONFIG_KEY,
    queryFn: () => ipc.obsidian.getConfig(),
    enabled: !mobile,
    staleTime: 60_000,
    retry: false,
  });
  return !mobile && Boolean(data?.enabled && data.write_enabled);
}
