import "@testing-library/jest-dom/vitest";
import i18n from "@/i18n";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { McpGroup } from "./McpGroup";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: { mcp: { status: vi.fn(), setEnabled: vi.fn(), resetToken: vi.fn() } },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

const off = {
  supported: true,
  enabled: false,
  running: false,
  url: null,
  token: null,
  tools: Array.from({ length: 11 }, (_, i) => `t${i}`),
  error: null,
};
const on = { ...off, enabled: true, running: true, url: "http://127.0.0.1:47411/mcp", token: "tok123" };

describe("McpGroup", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    mockIpc.mcp.status.mockReset().mockResolvedValue(off);
    mockIpc.mcp.setEnabled.mockReset().mockResolvedValue(on);
    mockIpc.mcp.resetToken.mockReset().mockResolvedValue({ ...on, token: "newtok" });
  });

  it("is hidden on phones", async () => {
    mockIpc.mcp.status.mockResolvedValue({ ...off, supported: false });
    const { container } = render(<McpGroup />);
    await waitFor(() => expect(mockIpc.mcp.status).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("is off by default and shows copyable configs with the token once turned on", async () => {
    render(<McpGroup />);
    const toggle = await screen.findByRole("switch", { name: "允许本机的 AI 工具读取课程资料" });
    expect(toggle).not.toBeChecked();
    // 说明收在标题旁的 ⓘ 里：写清只读、只限本机、内容会发给对方的大模型。
    fireEvent.click(screen.getByRole("button", { name: /接入其他 AI 工具/ }));
    expect(await screen.findByText(/共 11 个只读工具/)).toHaveTextContent("会发给它们自己用的大模型");
    expect(screen.queryByText(/claude mcp add/)).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() => expect(mockIpc.mcp.setEnabled).toHaveBeenCalledWith(true));
    expect(
      await screen.findByText(
        'claude mcp add --transport http coursepilot http://127.0.0.1:47411/mcp --header "Authorization: Bearer tok123"',
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /重置令牌/ }));
    // 两段配置都换成了新令牌。
    expect(await screen.findAllByText(/Bearer newtok"/)).toHaveLength(2);
    expect(screen.queryByText(/tok123/)).toBeNull();
  });
});
