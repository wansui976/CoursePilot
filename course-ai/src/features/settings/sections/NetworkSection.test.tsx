import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ProxySettings, ProxyView } from "@/lib/ipc";
import { NetworkSection } from "./NetworkSection";
import { proxyHasUser } from "./proxyUrl";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    network: { get: vi.fn(), save: vi.fn(), test: vi.fn() },
  },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

function view(settings: Partial<ProxySettings> = {}, hasPassword = false): ProxyView {
  return {
    settings: { mode: "system", url: "", domesticDirect: true, bypass: "", ...settings },
    hasPassword,
    domestic: ["bilibili.com", "deepseek.com"],
  };
}

describe("NetworkSection", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    for (const fn of Object.values(mockIpc.network)) fn.mockReset();
  });

  it("follows the system by default and only shows the address fields for a custom proxy", async () => {
    mockIpc.network.get.mockResolvedValue(view());
    render(<NetworkSection />);
    const system = await screen.findByRole("button", { name: "跟随系统" });
    expect(system).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByLabelText("代理地址")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "自定义" }));
    expect(screen.getByLabelText("代理地址")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "国内站点直连" })).toBeChecked();
    // 没写用户名就不要密码。
    expect(screen.queryByLabelText("代理密码")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存" })).toBeEnabled();
  });

  it("saves the form with a password only when the address names a user", async () => {
    mockIpc.network.get.mockResolvedValue(view({ mode: "custom", url: "http://127.0.0.1:7890" }));
    mockIpc.network.save.mockImplementation(async (settings: ProxySettings) => view(settings, true));
    render(<NetworkSection />);
    const url = await screen.findByLabelText("代理地址");
    fireEvent.change(url, { target: { value: "http://me@10.0.0.2:3128" } });
    const password = screen.getByLabelText("代理密码");
    expect(password).toHaveAttribute("placeholder", "没有就不填");
    fireEvent.change(password, { target: { value: "hunter2" } });
    fireEvent.change(screen.getByLabelText("另外不走代理的地址"), { target: { value: "corp.lan" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() =>
      expect(mockIpc.network.save).toHaveBeenCalledWith(
        { mode: "custom", url: "http://me@10.0.0.2:3128", domesticDirect: true, bypass: "corp.lan" },
        "hunter2",
      ),
    );
    expect(await screen.findByText("已保存，马上生效")).toBeInTheDocument();
    // 存过的密码不回读，只说存着。
    expect(screen.getByLabelText("代理密码")).toHaveValue("");
    expect(screen.getByLabelText("代理密码")).toHaveAttribute("placeholder", "已存在钥匙串里，不改就留空");
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
  });

  it("tests the unsaved form and lists each address with its route and result", async () => {
    mockIpc.network.get.mockResolvedValue(view({ mode: "custom", url: "http://127.0.0.1:7890" }));
    mockIpc.network.test.mockResolvedValue([
      { target: "overseas", name: "", host: "www.gstatic.com", direct: false, ok: true, ms: 231, status: 204, failure: null, detail: null },
      { target: "bilibili", name: "", host: "api.bilibili.com", direct: true, ok: true, ms: 48, status: 200, failure: null, detail: null },
      { target: "llm", name: "OpenAI", host: "api.openai.com", direct: false, ok: false, ms: null, status: null, failure: "proxy", detail: "connection refused" },
    ]);
    render(<NetworkSection />);
    fireEvent.click(await screen.findByRole("switch", { name: "国内站点直连" }));
    fireEvent.click(screen.getByRole("button", { name: "试一下" }));

    await waitFor(() =>
      expect(mockIpc.network.test).toHaveBeenCalledWith(
        { mode: "custom", url: "http://127.0.0.1:7890", domesticDirect: false, bypass: "" },
        undefined,
      ),
    );
    const results = await screen.findByRole("list", { name: "试连结果" });
    const rows = within(results).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("境外网站www.gstatic.com经代理231 ms");
    expect(rows[1]).toHaveTextContent("B 站api.bilibili.com直连48 ms");
    expect(rows[2]).toHaveTextContent("OpenAIapi.openai.com经代理代理连不上");
    expect(within(rows[2]).getByText("代理连不上")).toHaveAttribute("title", "connection refused");
  });

  it("does not claim a route when following the system", async () => {
    mockIpc.network.get.mockResolvedValue(view());
    mockIpc.network.test.mockResolvedValue([
      { target: "overseas", name: "", host: "www.gstatic.com", direct: false, ok: false, ms: null, status: null, failure: "timeout", detail: "timed out" },
    ]);
    render(<NetworkSection />);
    fireEvent.click(await screen.findByRole("button", { name: "试一下" }));
    const results = await screen.findByRole("list", { name: "试连结果" });
    expect(results).toHaveTextContent("境外网站www.gstatic.com超时");
    expect(results).not.toHaveTextContent("经代理");
  });

  it("shows why a save was refused", async () => {
    mockIpc.network.get.mockResolvedValue(view());
    mockIpc.network.save.mockRejectedValue("要写端口，比如 http://127.0.0.1:7890");
    render(<NetworkSection />);
    fireEvent.click(await screen.findByRole("button", { name: "自定义" }));
    fireEvent.change(screen.getByLabelText("代理地址"), { target: { value: "127.0.0.1" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/要写端口/)).toBeInTheDocument();
  });
});

describe("proxyHasUser", () => {
  it("reads the user from full and short addresses", () => {
    expect(proxyHasUser("http://me@10.0.0.2:3128")).toBe(true);
    expect(proxyHasUser("me@10.0.0.2:3128")).toBe(true);
    expect(proxyHasUser("socks5://127.0.0.1:7891")).toBe(false);
    expect(proxyHasUser("")).toBe(false);
    expect(proxyHasUser("http://[bad")).toBe(false);
  });
});
