import "@/i18n";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { act, cleanup, fireEvent, render as renderPlain, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { LocalLlmModel } from "@/lib/ipc";
import { LlmSettingsPanel, type LlmSettingsActions } from "./LlmSettingsPanel";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    ai: {
      getProfiles: vi.fn(),
      saveProfiles: vi.fn(),
      setApiKey: vi.fn(),
      hasApiKey: vi.fn(),
      listModels: vi.fn(),
      detectOllama: vi.fn(),
    },
    settings: { get: vi.fn() },
    workbuddy: {
      overview: vi.fn(),
      loginStart: vi.fn(),
      loginPoll: vi.fn(),
      checkin: vi.fn(),
      logout: vi.fn(),
    },
    huggingface: {
      account: vi.fn(),
      loginStart: vi.fn(),
      loginPoll: vi.fn(),
      loginCancel: vi.fn(),
      logout: vi.fn(),
    },
    openrouter: {
      loginStart: vi.fn(),
      loginPoll: vi.fn(),
      loginCancel: vi.fn(),
    },
    localLlm: {
      status: vi.fn(),
      download: vi.fn(),
      remove: vi.fn(),
      speedTest: vi.fn(),
    },
    localRewrite: { offer: vi.fn() },
    trae: {
      importLocal: vi.fn(),
      importJson: vi.fn(),
      overview: vi.fn(),
      logout: vi.fn(),
    },
  },
}));
const { confirmMock } = vi.hoisted(() => ({ confirmMock: vi.fn() }));

vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: confirmMock }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));
const { listeners } = vi.hoisted(() => ({ listeners: new Map<string, (event: { payload: unknown }) => void>() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    listeners.set(name, handler);
    return () => undefined;
  }),
}));

/** 「重写本机小模型写的」那一行走 Query 缓存。 */
function render(ui: ReactElement) {
  return renderPlain(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);
}

const profile = {
  id: "p1",
  name: "默认配置",
  kind: "openai" as const,
  base_url: "https://api.openai.com/v1",
  model: "gpt-4o-mini",
};

const deepseek = {
  id: "p2",
  name: "DeepSeek",
  kind: "openai" as const,
  base_url: "https://api.deepseek.com",
  model: "deepseek-flash",
};

const lightModel: LocalLlmModel = {
  id: "local:qwen3.5-2b",
  tier: "light",
  name: "Qwen3.5 2B",
  fileName: "Qwen3.5-2B-Q4_K_M.gguf",
  size: 1_280_835_840,
  installed: false,
  sizeOnDisk: 0,
  recommendedRamGb: 8,
  tasks: ["summary", "mindmap"],
  speed: null,
};
const standardModel: LocalLlmModel = {
  ...lightModel,
  id: "local:qwen3.5-4b",
  tier: "standard",
  name: "Qwen3.5 4B",
  fileName: "Qwen3.5-4B-Q4_K_M.gguf",
  size: 2_740_937_888,
  recommendedRamGb: 16,
  tasks: ["chapters", "summary", "mindmap"],
};
/** 16 GB 内存的电脑，两档都还没下载。 */
function localStatus(models = [lightModel, standardModel]) {
  return {
    supported: true,
    totalMemory: 16 * 1024 ** 3,
    recommendedTier: "standard" as const,
    slowTokensPerSecond: 8,
    models,
  };
}

/** 列表里那一行（不是旁边的「设为默认」单选点）。 */
async function findRow(name: string) {
  await screen.findAllByRole("button", { name: new RegExp(name) });
  const row = screen
    .getAllByRole("button", { name: new RegExp(name) })
    .find((button) => button.hasAttribute("aria-expanded") && button.textContent?.includes(name));
  if (!row) throw new Error(`no row for ${name}`);
  return row;
}

async function expand(name: string) {
  fireEvent.click(await findRow(name));
  return screen.findByLabelText("名称");
}

async function addFromDialog(tile: RegExp | string) {
  fireEvent.click(await screen.findByRole("button", { name: "添加模型" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: tile }));
  return screen.findByLabelText("名称");
}

function openConnection() {
  fireEvent.click(screen.getByRole("button", { name: "连接设置" }));
}

describe("LlmSettingsPanel", () => {
  beforeEach(() => {
    mockIpc.localRewrite.offer.mockReset().mockResolvedValue(null);
    mockIpc.trae.overview.mockReset().mockResolvedValue(null);
    mockIpc.ai.getProfiles.mockReset().mockResolvedValue([profile]);
    mockIpc.ai.saveProfiles.mockReset().mockResolvedValue(undefined);
    mockIpc.ai.setApiKey.mockReset().mockResolvedValue(undefined);
    mockIpc.ai.hasApiKey.mockReset().mockResolvedValue(false);
    mockIpc.ai.listModels.mockReset().mockResolvedValue({
      models: [
        {
          id: "gpt-4o-mini",
          context_window: 128000,
          max_output_tokens: 16384,
          input_price: 0.15,
          output_price: 0.6,
          capabilities: { vision: true, tools: true, json: true, reasoning: false },
          source: "catalog",
        },
      ],
      cached: false,
      fetched_at: Date.now(),
      source: "live",
    });
    mockIpc.settings.get.mockReset().mockResolvedValue(null);
    mockIpc.ai.detectOllama.mockReset().mockResolvedValue(null);
    mockIpc.workbuddy.overview.mockReset().mockResolvedValue({
      account: null,
      credits: null,
      creditsError: null,
      checkin: null,
      checkinError: null,
    });
    mockIpc.huggingface.account.mockReset().mockResolvedValue(null);
    for (const fn of [
      mockIpc.huggingface.loginStart,
      mockIpc.huggingface.loginPoll,
      mockIpc.huggingface.logout,
      mockIpc.openrouter.loginStart,
      mockIpc.openrouter.loginPoll,
    ]) {
      fn.mockReset();
    }
    mockIpc.huggingface.loginCancel.mockReset().mockResolvedValue(undefined);
    mockIpc.localLlm.status.mockReset().mockResolvedValue(localStatus());
    mockIpc.localLlm.download.mockReset().mockResolvedValue(undefined);
    mockIpc.localLlm.remove.mockReset().mockResolvedValue(undefined);
    mockIpc.localLlm.speedTest.mockReset();
    mockIpc.openrouter.loginCancel.mockReset().mockResolvedValue(undefined);
    confirmMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("lists each profile on one line and marks only problems", async () => {
    mockIpc.ai.getProfiles.mockResolvedValue([
      profile,
      { id: "o1", name: "我的 Ollama", kind: "ollama", base_url: "http://127.0.0.1:11434", model: "qwen2.5:7b" },
    ]);
    render(<LlmSettingsPanel />);

    const row = await findRow("默认配置");
    expect(row).toHaveTextContent("gpt-4o-mini");
    expect(row).toHaveAttribute("aria-expanded", "false");
    // 没存 Key 的才挂小签；本地模型不需要 Key。
    await waitFor(() => expect(row).toHaveTextContent("缺 Key"));
    expect(await findRow("我的 Ollama")).not.toHaveTextContent("缺 Key");
    // 默认模型是第一份；单选点用中性墨色表示，不写字。
    expect(screen.getByRole("button", { name: "设为默认：默认配置" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "设为默认：我的 Ollama" })).toHaveAttribute("aria-pressed", "false");
    // 收着的时候没有表单。
    expect(screen.queryByLabelText("名称")).not.toBeInTheDocument();
  });

  it("expands one profile into labeled fields", async () => {
    render(<LlmSettingsPanel />);
    expect(await expand("默认配置")).toHaveValue(profile.name);
    expect(screen.getByLabelText("API Key")).toBeInTheDocument();
    expect(screen.getByLabelText("模型")).toHaveValue(profile.model);
    // 地址这类收在「连接设置」里。
    expect(screen.queryByLabelText("Base URL")).not.toBeInTheDocument();
    openConnection();
    expect(screen.getByLabelText("Base URL")).toHaveValue(profile.base_url);
    expect(screen.getByLabelText("协议")).toHaveValue("openai");
  });

  it("offers a running local Ollama in the list and adds it with a chat model", async () => {
    mockIpc.ai.detectOllama.mockResolvedValue(["nomic-embed-text:latest", "qwen2.5:7b"]);
    render(<LlmSettingsPanel />);

    fireEvent.click(await screen.findByRole("button", { name: "添加本机 Ollama" }));

    expect(await screen.findByLabelText("名称")).toHaveValue("Ollama（本机）");
    // 嵌入模型不能聊天：跳过 nomic-embed-text，默认选 qwen2.5:7b。
    expect(screen.getByLabelText("模型")).toHaveValue("qwen2.5:7b");
    expect(screen.queryByLabelText("API Key")).not.toBeInTheDocument();
    openConnection();
    expect(screen.getByLabelText("Base URL")).toHaveValue("http://127.0.0.1:11434");
    // 加上之后那一行就收起，不再重复劝。
    expect(screen.queryByRole("button", { name: "添加本机 Ollama" })).not.toBeInTheDocument();
  });

  it("says how to pull a model when Ollama is running but empty", async () => {
    mockIpc.ai.detectOllama.mockResolvedValue([]);
    render(<LlmSettingsPanel />);
    expect(await screen.findByText("本机 Ollama")).toBeInTheDocument();
    expect(screen.getByText("还没有模型")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "添加本机 Ollama" })).not.toBeInTheDocument();
  });

  it("does not mention Ollama when it is not running or already configured", async () => {
    render(<LlmSettingsPanel />);
    await findRow("默认配置");
    await waitFor(() => expect(mockIpc.ai.detectOllama).toHaveBeenCalled());
    expect(screen.queryByText("本机 Ollama")).not.toBeInTheDocument();

    mockIpc.ai.detectOllama.mockResolvedValue(["qwen2.5:7b"]);
    mockIpc.ai.getProfiles.mockResolvedValue([
      { id: "o1", name: "我的 Ollama", kind: "ollama", base_url: "http://127.0.0.1:11434", model: "qwen2.5:7b" },
    ]);
    cleanup();
    render(<LlmSettingsPanel />);
    await findRow("我的 Ollama");
    await waitFor(() => expect(mockIpc.ai.detectOllama).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("本机 Ollama")).not.toBeInTheDocument();
  });

  it("asks before deleting and saves right away", async () => {
    confirmMock.mockResolvedValue(false);
    render(<LlmSettingsPanel />);
    await expand("默认配置");

    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() =>
      expect(confirmMock).toHaveBeenCalledWith(
        expect.stringContaining("默认配置"),
        expect.objectContaining({ kind: "warning" }),
      ),
    );
    // 取消 → 配置保留，也没存。
    expect(screen.getByLabelText("名称")).toBeInTheDocument();
    expect(mockIpc.ai.saveProfiles).not.toHaveBeenCalled();

    confirmMock.mockResolvedValue(true);
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(mockIpc.ai.saveProfiles).toHaveBeenCalledOnce());
    expect(JSON.parse(mockIpc.ai.saveProfiles.mock.calls[0][0])).toEqual([]);
    expect(await screen.findByText("还没有模型")).toBeInTheDocument();
  });

  it("shows why saving failed next to the save button", async () => {
    mockIpc.ai.saveProfiles.mockRejectedValue(new Error("disk full"));
    render(<LlmSettingsPanel />);
    fireEvent.change(await expand("默认配置"), { target: { value: "改个名" } });

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("保存失败：磁盘空间不足，请清理后重试。");
    // 没存上就不收起，改的字还在。
    expect(screen.getByLabelText("名称")).toHaveValue("改个名");
  });

  it("shows a load error instead of a misleading empty state", async () => {
    mockIpc.ai.getProfiles.mockRejectedValue(new Error("database unavailable"));
    render(<LlmSettingsPanel />);

    expect(await screen.findByRole("alert")).toHaveTextContent("读不了模型配置：database unavailable");
    expect(screen.queryByText("还没有模型")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "添加模型" })).not.toBeInTheDocument();
  });

  it("reports routing read failures but tolerates malformed routing JSON", async () => {
    mockIpc.settings.get.mockRejectedValueOnce(new Error("db locked"));
    const { unmount } = render(<LlmSettingsPanel />);
    expect(await screen.findByRole("alert")).toHaveTextContent("db locked");
    unmount();

    mockIpc.settings.get.mockResolvedValueOnce("not-json");
    render(<LlmSettingsPanel />);
    await findRow("默认配置");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("tracks unsaved edits and collapses once saved", async () => {
    const onDirtyChange = vi.fn();
    render(<LlmSettingsPanel onDirtyChange={onDirtyChange} />);
    const name = await expand("默认配置");
    // 没改就不能存。
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();

    fireEvent.change(name, { target: { value: "修改后的配置" } });
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(mockIpc.ai.saveProfiles).toHaveBeenCalledOnce());
    expect(JSON.parse(mockIpc.ai.saveProfiles.mock.calls[0][0])[0].name).toBe("修改后的配置");
    await waitFor(() => expect(screen.queryByLabelText("名称")).not.toBeInTheDocument());
    expect(await findRow("修改后的配置")).toBeInTheDocument();
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
  });

  it("loads the model list when it is opened, with context and price", async () => {
    render(<LlmSettingsPanel />);
    await expand("默认配置");
    fireEvent.click(screen.getByRole("button", { name: "模型列表" }));

    await waitFor(() =>
      expect(mockIpc.ai.listModels).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }), null, false),
    );
    const option = await screen.findByRole("option", { name: /gpt-4o-mini/ });
    expect(option).toHaveTextContent("128K");
    expect(option).toHaveTextContent(/¥1\.00 \/ ¥4\.00/);

    // 「刷新」绕过缓存。
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(mockIpc.ai.listModels).toHaveBeenLastCalledWith(expect.anything(), null, true));

    fireEvent.click(await screen.findByRole("option", { name: /gpt-4o-mini/ }));
    expect(screen.getByLabelText("模型")).toHaveValue("gpt-4o-mini");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("tests the connection with the typed key", async () => {
    render(<LlmSettingsPanel />);
    await expand("默认配置");
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-try" } });

    fireEvent.click(screen.getByRole("button", { name: "测试" }));

    expect(await screen.findByRole("status")).toHaveTextContent("连接正常 · 1 个模型");
    expect(mockIpc.ai.listModels).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }), "sk-try", true);
    // 测试不算改动，也不存。
    expect(mockIpc.ai.saveProfiles).not.toHaveBeenCalled();
  });

  it("adds a profile from a provider tile", async () => {
    render(<LlmSettingsPanel />);
    await findRow("默认配置");

    expect(await addFromDialog("Anthropic")).toHaveValue("Anthropic");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    openConnection();
    expect(screen.getByLabelText("协议")).toHaveValue("anthropic");
    expect(screen.getByLabelText("Base URL")).toHaveValue("https://api.anthropic.com");

    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-ant" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mockIpc.ai.saveProfiles).toHaveBeenCalledOnce());
    const [list, routing, keys] = mockIpc.ai.saveProfiles.mock.calls[0];
    const saved = JSON.parse(list);
    expect(saved).toHaveLength(2);
    expect(saved[1]).toMatchObject({ name: "Anthropic", kind: "anthropic" });
    // 加一份新的不换掉原来的默认模型。
    expect(JSON.parse(routing).notes).toBe("p1");
    expect(keys).toEqual({ [saved[1].id]: "sk-ant" });
  });

  it("adds a custom endpoint from a pasted URL", async () => {
    render(<LlmSettingsPanel />);
    await findRow("默认配置");
    fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("搜索"), { target: { value: "https://llm.example.com/v1" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "自定义：llm.example.com" }));

    expect(await screen.findByLabelText("名称")).toHaveValue("llm.example.com");
    // 自定义的一进来就把连接设置摊开。
    expect(screen.getByLabelText("Base URL")).toHaveValue("https://llm.example.com/v1");
  });

  it("adds WorkBuddy without a key or address and puts the risk in front of the sign-in", async () => {
    render(<LlmSettingsPanel />);
    await findRow("默认配置");

    expect(await addFromDialog(/WorkBuddy/)).toHaveValue("WorkBuddy 积分（非官方）");
    expect(await screen.findByRole("note")).toHaveTextContent("非官方接入，有风险");
    expect(screen.queryByLabelText("API Key")).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "登录 WorkBuddy" })).toBeDisabled();
    openConnection();
    expect(screen.queryByLabelText("Base URL")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("协议")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mockIpc.ai.saveProfiles).toHaveBeenCalled());
    const saved = JSON.parse(mockIpc.ai.saveProfiles.mock.calls[0][0]);
    expect(saved[1]).toMatchObject({
      kind: "openai",
      base_url: "https://copilot.tencent.com/v2",
      model: "deepseek-v4.1-flash",
      key_required: false,
    });
    expect(await findRow("WorkBuddy")).toHaveTextContent("非官方");
  });

  it("leaves the connection settings out for Trae, which takes no output cap", async () => {
    render(<LlmSettingsPanel />);
    await findRow("默认配置");

    expect(await addFromDialog(/Trae/)).toHaveValue("Trae 积分（非官方）");
    expect(await screen.findByRole("note")).toBeInTheDocument();
    expect(screen.queryByLabelText("API Key")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "连接设置" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "测试" })).toBeInTheDocument();
  });

  it("adds the on-device model at the tier this computer's memory recommends, with no key, address or test", async () => {
    render(<LlmSettingsPanel />);
    await findRow("默认配置");

    expect(await addFromDialog("本机小模型")).toHaveValue("本机小模型");
    expect(await screen.findByLabelText("档位")).toHaveValue("local:qwen3.5-4b");
    expect(screen.getByRole("option", { name: "标准 · Qwen3.5 4B（推荐）" })).toBeInTheDocument();
    expect(screen.queryByLabelText("API Key")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("模型")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "连接设置" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "测试" })).not.toBeInTheDocument();

    // 下载是这台电脑上的文件：点了就下，不等保存；下完列表那一行的「还没下载」跟着去掉。
    mockIpc.localLlm.status.mockResolvedValue(
      localStatus([lightModel, { ...standardModel, installed: true, sizeOnDisk: standardModel.size }]),
    );
    fireEvent.click(screen.getByRole("button", { name: "下载 2.6 GB" }));
    await waitFor(() => expect(mockIpc.localLlm.download).toHaveBeenCalledWith("local:qwen3.5-4b"));
    expect(await screen.findByRole("button", { name: "测速" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mockIpc.ai.saveProfiles).toHaveBeenCalled());
    const saved = JSON.parse(mockIpc.ai.saveProfiles.mock.calls[0][0]);
    expect(saved[1]).toMatchObject({
      kind: "openai",
      base_url: "http://127.0.0.1/coursepilot-local",
      model: "local:qwen3.5-4b",
      key_required: false,
    });
    const row = await findRow("本机小模型");
    expect(row).toHaveTextContent("Qwen3.5-4B-Q4_K_M.gguf");
    expect(row).not.toHaveTextContent("还没下载");
    expect(row).not.toHaveTextContent("缺 Key");
  });

  it("tags an on-device model whose file isn't downloaded, and says when it runs slowly here", async () => {
    const local = {
      id: "l1",
      name: "本机小模型",
      kind: "openai" as const,
      base_url: "http://127.0.0.1/coursepilot-local",
      model: "local:qwen3.5-4b",
      key_required: false,
    };
    mockIpc.ai.getProfiles.mockResolvedValue([profile, local]);
    render(<LlmSettingsPanel />);
    const row = await findRow("本机小模型");
    await waitFor(() => expect(row).toHaveTextContent("还没下载"));

    mockIpc.localLlm.status.mockResolvedValue(
      localStatus([lightModel, { ...standardModel, installed: true, sizeOnDisk: standardModel.size }]),
    );
    await expand("本机小模型");
    const speed = {
      modelId: "local:qwen3.5-4b",
      tokensPerSecond: 5.24,
      promptTokensPerSecond: 88,
      loadMs: 2400,
      device: "CPU",
      measuredAt: 1,
    };
    mockIpc.localLlm.speedTest.mockResolvedValue(speed);
    fireEvent.click(await screen.findByRole("button", { name: "测速" }));
    mockIpc.localLlm.status.mockResolvedValue(
      localStatus([lightModel, { ...standardModel, installed: true, sizeOnDisk: standardModel.size, speed }]),
    );
    expect(await screen.findByText("5.2 token/秒 · CPU")).toBeInTheDocument();
    expect(mockIpc.localLlm.speedTest).toHaveBeenCalledWith("local:qwen3.5-4b");
    expect(screen.getByText(/偏慢，一讲要几分钟；可以换轻的一档/)).toBeInTheDocument();
  });

  it("notices a download that was started before the settings were reopened has finished", async () => {
    const local = {
      id: "l1",
      name: "本机小模型",
      kind: "openai" as const,
      base_url: "http://127.0.0.1/coursepilot-local",
      model: "local:qwen3.5-4b",
      key_required: false,
    };
    mockIpc.ai.getProfiles.mockResolvedValue([profile, local]);
    render(<LlmSettingsPanel />);
    await expand("本机小模型");
    await screen.findByRole("button", { name: "下载 2.6 GB" });
    const send = (payload: object) =>
      act(async () => listeners.get("local-llm:download")?.({ payload: { id: local.model, error: null, ...payload } }));
    await send({ received: 50, total: 100, done: false });
    expect(screen.getByRole("button", { name: "下载中 50%" })).toBeDisabled();

    mockIpc.localLlm.status.mockResolvedValue(
      localStatus([lightModel, { ...standardModel, installed: true, sizeOnDisk: standardModel.size }]),
    );
    await send({ received: 100, total: 100, done: true });
    expect(await screen.findByRole("button", { name: "测速" })).toBeInTheDocument();
    await waitFor(async () => expect(await findRow("本机小模型")).not.toHaveTextContent("还没下载"));
    expect(mockIpc.localLlm.download).not.toHaveBeenCalled();
  });

  it("takes in profiles synced from another device without losing the draft or deleting them on save", async () => {
    mockIpc.ai.getProfiles.mockResolvedValue([profile]);
    render(<LlmSettingsPanel />);
    fireEvent.change(await expand("默认配置"), { target: { value: "改过的名字" } });

    mockIpc.ai.getProfiles.mockResolvedValue([profile, deepseek]);
    await act(async () => listeners.get("remote-sync:llm")?.({ payload: null }));
    expect(await findRow("DeepSeek")).toBeInTheDocument();
    expect(screen.getByLabelText("名称")).toHaveValue("改过的名字");

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mockIpc.ai.saveProfiles).toHaveBeenCalled());
    const saved = JSON.parse(mockIpc.ai.saveProfiles.mock.lastCall?.[0] as string) as { id: string }[];
    expect(saved.map((one) => one.id)).toEqual(["p1", "p2"]);
  });

  it("exposes a discard action that drops the draft", async () => {
    let actions: LlmSettingsActions | null = null;
    const onDirtyChange = vi.fn();
    render(
      <LlmSettingsPanel
        onDirtyChange={onDirtyChange}
        onRegisterActions={(next) => {
          actions = next;
        }}
      />,
    );
    fireEvent.change(await expand("默认配置"), { target: { value: "不保存的修改" } });
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));

    act(() => actions?.discard());

    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
    expect(await expand("默认配置")).toHaveValue(profile.name);
  });

  it("asks before switching away from unsaved edits", async () => {
    mockIpc.ai.getProfiles.mockResolvedValue([profile, deepseek]);
    confirmMock.mockResolvedValue(false);
    render(<LlmSettingsPanel />);
    fireEvent.change(await expand("默认配置"), { target: { value: "改了一半" } });

    fireEvent.click(await findRow("DeepSeek"));
    await waitFor(() =>
      expect(confirmMock).toHaveBeenCalledWith("放弃未保存的修改？", expect.objectContaining({ kind: "warning" })),
    );
    expect(screen.getByLabelText("名称")).toHaveValue("改了一半");

    confirmMock.mockResolvedValue(true);
    fireEvent.click(await findRow("DeepSeek"));
    await waitFor(() => expect(screen.getByLabelText("名称")).toHaveValue("DeepSeek"));
  });

  it("does not let a failed load overwrite the saved config", async () => {
    let actions: LlmSettingsActions | null = null;
    mockIpc.ai.getProfiles.mockRejectedValueOnce(new Error("db locked"));
    render(
      <LlmSettingsPanel
        onRegisterActions={(next) => {
          actions = next;
        }}
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("db locked");
    expect(screen.queryByRole("button", { name: "保存" })).not.toBeInTheDocument();
    let ok: boolean | undefined;
    await act(async () => {
      ok = await actions?.save();
    });
    expect(ok).toBe(false);
    expect(mockIpc.ai.saveProfiles).not.toHaveBeenCalled();

    // 重试成功后恢复，错误条消失。
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await findRow("默认配置");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("switches the default from the list and drops a legacy digest route", async () => {
    mockIpc.ai.getProfiles.mockResolvedValue([profile, { ...deepseek, name: "便宜配置" }]);
    // 旧版本允许把 digest 单独挂在另一份配置上：保存后这个键必须消失。
    mockIpc.settings.get.mockResolvedValue(JSON.stringify({ notes: "p1", digest: "p2" }));
    render(<LlmSettingsPanel />);

    const cheap = await screen.findByRole("button", { name: "设为默认：便宜配置" });
    expect(cheap).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(cheap);

    await waitFor(() => expect(mockIpc.ai.saveProfiles).toHaveBeenCalledOnce());
    const routing = JSON.parse(mockIpc.ai.saveProfiles.mock.calls[0][1]);
    expect(routing.notes).toBe("p2");
    expect(routing.assistant).toBe("p2");
    expect(routing.digest).toBeUndefined();
    await waitFor(() => expect(cheap).toHaveAttribute("aria-pressed", "true"));
  });

  it("asks about rewriting the local model's work once an online model becomes the default", async () => {
    mockIpc.ai.getProfiles.mockResolvedValue([profile, deepseek]);
    mockIpc.settings.get.mockResolvedValue(JSON.stringify({ notes: "p1" }));
    render(<LlmSettingsPanel />);
    const online = await screen.findByRole("button", { name: "设为默认：DeepSeek" });
    await waitFor(() => expect(mockIpc.localRewrite.offer).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "重写" })).not.toBeInTheDocument();

    mockIpc.localRewrite.offer.mockResolvedValue({
      profileName: "DeepSeek",
      videos: 3,
      courses: [{ id: "c1", name: "高等数学", videos: 3 }],
    });
    fireEvent.click(online);
    expect(await screen.findByText(/有 3 讲是本机小模型整理的/)).toBeInTheDocument();
  });

  it("offers deep thinking only for the official DeepSeek API, off by default, and saves it", async () => {
    mockIpc.ai.getProfiles.mockResolvedValue([profile, deepseek]);
    render(<LlmSettingsPanel />);

    await expand("默认配置");
    expect(screen.queryByRole("switch", { name: "深度思考" })).not.toBeInTheDocument();

    fireEvent.click(await findRow("DeepSeek"));
    const toggle = await screen.findByRole("switch", { name: "深度思考" });
    expect(toggle).toHaveAttribute("aria-checked", "false");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mockIpc.ai.saveProfiles).toHaveBeenCalledOnce());
    const saved = JSON.parse(mockIpc.ai.saveProfiles.mock.calls[0][0]);
    expect(saved.find((p: { id: string }) => p.id === "p2").thinking).toBe(true);
    expect(saved.find((p: { id: string }) => p.id === "p1").thinking).toBeUndefined();
  });

  it("sends a typed key in the same save call as the profiles", async () => {
    render(<LlmSettingsPanel />);
    await expand("默认配置");

    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-draft" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(mockIpc.ai.saveProfiles).toHaveBeenCalledOnce());
    expect(mockIpc.ai.saveProfiles.mock.calls[0][2]).toEqual({ p1: "sk-draft" });
  });

  it("blocks saving a profile with an empty model name", async () => {
    render(<LlmSettingsPanel />);
    await findRow("默认配置");
    await addFromDialog("自定义");

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("模型不能为空");
    expect(mockIpc.ai.saveProfiles).not.toHaveBeenCalled();
  });

  it("asks for the key again when an endpoint with a stored key is changed", async () => {
    mockIpc.ai.hasApiKey.mockResolvedValue(true);
    render(<LlmSettingsPanel />);
    await expand("默认配置");
    await waitFor(() => expect(screen.getByLabelText("API Key")).toHaveAttribute("placeholder", "••••••••"));

    openConnection();
    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "https://attacker.example/v1" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("改了地址，要重新填 Key");
    expect(mockIpc.ai.saveProfiles).not.toHaveBeenCalled();

    // 输入新 Key 后允许保存，Key 与配置一起提交。
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-new" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mockIpc.ai.saveProfiles).toHaveBeenCalledOnce());
    expect(mockIpc.ai.saveProfiles.mock.calls[0][2]).toEqual({ p1: "sk-new" });
  });

  it("does not keep a key for a new profile cancelled before saving", async () => {
    render(<LlmSettingsPanel />);
    await findRow("默认配置");
    await addFromDialog("自定义");
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-orphan" } });

    // 新的还没存：「取消」直接丢掉，不问。
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByLabelText("名称")).not.toBeInTheDocument());
    expect(confirmMock).not.toHaveBeenCalled();

    fireEvent.change(await expand("默认配置"), { target: { value: "改个名" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mockIpc.ai.saveProfiles).toHaveBeenCalledOnce());
    expect(mockIpc.ai.saveProfiles.mock.calls[0][2]).toEqual({});
    const savedProfiles = JSON.parse(mockIpc.ai.saveProfiles.mock.calls[0][0]);
    expect(savedProfiles.map((saved: { id: string }) => saved.id)).toEqual(["p1"]);
  });

  it("signs in with OpenRouter in the browser and saves the key it hands back", async () => {
    const openrouter = {
      id: "or1",
      name: "OpenRouter",
      kind: "openai" as const,
      base_url: "https://openrouter.ai/api/v1",
      model: "openai/gpt-5.4-mini",
    };
    mockIpc.ai.getProfiles.mockResolvedValue([openrouter]);
    mockIpc.openrouter.loginStart.mockResolvedValue({ id: "L1", url: "https://openrouter.ai/auth?x=1" });
    mockIpc.openrouter.loginPoll.mockResolvedValueOnce(null).mockResolvedValue({ key: "sk-or-v1-new" });
    render(<LlmSettingsPanel />);
    await expand("OpenRouter");
    // 登录拿回的就是一把 Key：Key 那一行照旧在。
    expect(screen.getByLabelText("API Key")).toBeInTheDocument();

    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(screen.getByRole("button", { name: "用 OpenRouter 登录" }));
    expect(await screen.findByText("在浏览器里完成登录…")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100);
    });
    await waitFor(() => expect(mockIpc.ai.saveProfiles).toHaveBeenCalled());
    expect(mockIpc.ai.saveProfiles.mock.calls[0][2]).toEqual({ or1: "sk-or-v1-new" });
    await waitFor(() => expect(screen.queryByLabelText("名称")).not.toBeInTheDocument());
    expect(await findRow("OpenRouter")).not.toHaveTextContent("缺 Key");
  });

  it("hides the Hugging Face access token once the account is signed in", async () => {
    const hf = {
      id: "hf1",
      name: "Hugging Face",
      kind: "openai" as const,
      base_url: "https://router.huggingface.co/v1",
      model: "deepseek-ai/DeepSeek-V4.1-Flash",
    };
    mockIpc.ai.getProfiles.mockResolvedValue([hf]);
    mockIpc.huggingface.loginStart.mockResolvedValue({ id: "H1", url: "https://huggingface.co/oauth/authorize?x" });
    mockIpc.huggingface.loginPoll.mockResolvedValue({
      username: "student",
      name: null,
      isPro: true,
      canPay: true,
      inferenceGranted: true,
      expired: false,
    });
    render(<LlmSettingsPanel />);
    await expand("Hugging Face");
    // 没登录：登录按钮，下面照旧能填 Access Token。
    const login = await screen.findByRole("button", { name: "使用 Hugging Face 登录" });
    expect(screen.getByLabelText("API Key")).toBeInTheDocument();

    mockIpc.huggingface.account.mockResolvedValue({
      username: "student",
      name: null,
      isPro: true,
      canPay: true,
      inferenceGranted: true,
      expired: false,
    });
    mockIpc.ai.hasApiKey.mockResolvedValue(true);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(login);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(await screen.findByText("student")).toBeInTheDocument();
    expect(screen.getByText("PRO")).toBeInTheDocument();
    expect(screen.getByText(/已连接。之后用这份配置提问、生成都记在你的 Hugging Face 账号上/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByLabelText("API Key")).not.toBeInTheDocument());
    // 登录了就不算缺 Key。
    await waitFor(() => expect(mockIpc.ai.hasApiKey).toHaveBeenCalledWith("hf1"));
    expect(await findRow("Hugging Face")).not.toHaveTextContent("缺 Key");
  });
});
