// 设置里「接入其他 AI 工具（MCP）」给出的两段可复制配置。

/** 给 Claude Code 的一行命令。 */
export function claudeCodeCommand(url: string, token: string): string {
  return `claude mcp add --transport http coursepilot ${url} --header "Authorization: Bearer ${token}"`;
}

/** 通用的 JSON 配置（Cursor 等按 url + headers 写远程服务器的客户端）。 */
export function genericConfig(url: string, token: string): string {
  return JSON.stringify(
    { mcpServers: { coursepilot: { url, headers: { Authorization: `Bearer ${token}` } } } },
    null,
    2,
  );
}
