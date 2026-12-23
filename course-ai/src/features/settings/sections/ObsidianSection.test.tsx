import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ObsidianConfigView, ObsidianStatus, ObsidianTestResult } from "@/lib/types";
import { ObsidianSection } from "./ObsidianSection";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    obsidian: {
      getConfig: vi.fn(),
      saveConfig: vi.fn(),
      test: vi.fn(),
      status: vi.fn((): Promise<ObsidianStatus> => Promise.resolve({ state: "disabled" })),
      applyEdit: vi.fn(),
      setToken: vi.fn(),
      hasToken: vi.fn(),
    },
  },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

function renderSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ObsidianSection />
    </QueryClientProvider>,
  );
}

function config(overrides: Partial<ObsidianConfigView> = {}): ObsidianConfigView {
  return {
    enabled: false,
    preset: "local_rest_api",
    transport: "http",
    url: "http://127.0.0.1:27123/mcp/",
    write_enabled: true,
    write_path_prefix: "",
    tls_skip_verify: false,
    allow_custom_host: false,
    note_path_template: "CoursePilot/{course}/{title}.md",
    use_in_answers: false,
    daily_log_enabled: false,
    daily_note_template: "{date}.md",
    vault_dir: "",
    attachment_dir: "附件/CoursePilot",
    has_token: false,
    ...overrides,
  };
}

function testResult(ok: boolean): ObsidianTestResult {
  return {
    ok,
    server: "Obsidian Local REST API",
    tool_count: 16,
    capabilities: {
      search: true,
      read: true,
      list: true,
      create: true,
      update_section: true,
      server: "Obsidian Local REST API",
      tool_count: 16,
    },
    latency_ms: 42,
    error: ok ? null : "connection refused",
  };
}

describe("ObsidianSection", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    for (const fn of Object.values(mockIpc.obsidian)) {
      fn.mockReset().mockResolvedValue(undefined);
    }
    mockIpc.obsidian.getConfig.mockResolvedValue(config());
    mockIpc.obsidian.hasToken.mockResolvedValue(false);
  });

  it("保存开关和地址，并在保存后测试连接", async () => {
    mockIpc.obsidian.test.mockResolvedValue(testResult(true));
    renderSection();

    const toggle = await screen.findByRole("switch", { name: "启用 Obsidian 集成" });
    fireEvent.click(toggle);
    // 标签和输入框连着：读屏念得出这是哪一项，点标签也能聚焦输入框。
    expect(screen.getByLabelText("MCP 地址")).toHaveValue("http://127.0.0.1:27123/mcp/");
    fireEvent.change(screen.getByDisplayValue("http://127.0.0.1:27123/mcp/"), {
      target: { value: "http://127.0.0.1:27123/mcp/" },
    });

    fireEvent.click(screen.getByRole("button", { name: "保存并测试连接" }));
    await waitFor(() =>
      expect(mockIpc.obsidian.saveConfig).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: true, preset: "local_rest_api" }),
      ),
    );
    expect(mockIpc.obsidian.test).toHaveBeenCalled();
    expect(await screen.findByText(/连接成功：Obsidian Local REST API/)).toBeInTheDocument();
    expect(screen.getByText("按标题修改")).toBeInTheDocument();
  });

  it("保存新的 API Key，已配置时只显示状态不回显", async () => {
    mockIpc.obsidian.getConfig.mockResolvedValue(config({ has_token: true }));
    renderSection();

    expect(await screen.findByText("已配置")).toBeInTheDocument();
    const input = screen.getByPlaceholderText("留空 = 不修改已保存的 Key");
    fireEvent.change(input, { target: { value: "new-key" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(mockIpc.obsidian.setToken).toHaveBeenCalledWith("new-key"));
    expect(mockIpc.obsidian.saveConfig).toHaveBeenCalled();
  });

  it("测试失败时展示服务端返回的原因", async () => {
    mockIpc.obsidian.test.mockResolvedValue(testResult(false));
    renderSection();
    await screen.findByRole("switch", { name: "启用 Obsidian 集成" });
    fireEvent.click(screen.getByRole("button", { name: "保存并测试连接" }));
    expect(await screen.findByText(/连接失败：connection refused/)).toBeInTheDocument();
  });

  it("启用后顶上显示连接状态，连不上时写出原因", async () => {
    mockIpc.obsidian.getConfig.mockResolvedValue(config({ enabled: true, has_token: true }));
    mockIpc.obsidian.status.mockResolvedValueOnce({
      state: "offline",
      message: "Obsidian 没有在运行（127.0.0.1:27123 连不上）",
    });
    renderSection();
    expect(await screen.findByText("连不上")).toBeInTheDocument();
    expect(screen.getByText(/没有在运行/)).toBeInTheDocument();
    mockIpc.obsidian.status.mockResolvedValueOnce({ state: "online", server: "Local REST API" });
    fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
    expect(await screen.findByText("已连接 · Local REST API")).toBeInTheDocument();
  });
});
