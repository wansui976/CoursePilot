import { describe, expect, it } from "vitest";
import { claudeCodeCommand, genericConfig } from "./mcpConfig";

describe("MCP 连接配置", () => {
  const url = "http://127.0.0.1:47411/mcp";
  it("gives Claude Code a one-line http transport command with the bearer token", () => {
    expect(claudeCodeCommand(url, "abc")).toBe(
      'claude mcp add --transport http coursepilot http://127.0.0.1:47411/mcp --header "Authorization: Bearer abc"',
    );
  });

  it("gives other clients a url + headers entry", () => {
    expect(JSON.parse(genericConfig(url, "abc"))).toEqual({
      mcpServers: { coursepilot: { url, headers: { Authorization: "Bearer abc" } } },
    });
  });
});
