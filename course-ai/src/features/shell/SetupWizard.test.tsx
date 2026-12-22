import "@testing-library/jest-dom/vitest";
import "@/i18n";
import i18n from "@/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SetupWizard } from "./SetupWizard";

const { mockIpc, mockMobile } = vi.hoisted(() => ({
  mockMobile: { value: false },
  mockIpc: {
    pipeline: { asrReady: vi.fn() },
    whisper: { list: vi.fn(), download: vi.fn() },
    settings: { get: vi.fn(), set: vi.fn() },
    app: { networkInfo: vi.fn() },
    ai: {
      detectOllama: vi.fn(),
      lectureEstimate: vi.fn(),
      listModels: vi.fn(),
      saveProfiles: vi.fn(),
      getProfiles: vi.fn(),
    },
    localLlm: { status: vi.fn(), download: vi.fn() },
  },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  isMobile: () => mockMobile.value,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: vi.fn(async () => true) }));

/** 16 GB 内存的电脑：推荐标准档，还没下载。 */
const localStatus = {
  supported: true,
  totalMemory: 16 * 1024 ** 3,
  recommendedTier: "standard",
  slowTokensPerSecond: 8,
  models: [
    {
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
    },
    {
      id: "local:qwen3.5-4b",
      tier: "standard",
      name: "Qwen3.5 4B",
      fileName: "Qwen3.5-4B-Q4_K_M.gguf",
      size: 2_740_937_888,
      installed: false,
      sizeOnDisk: 0,
      recommendedRamGb: 16,
      tasks: ["chapters", "summary", "mindmap"],
      speed: null,
    },
  ],
};

const sensevoice = {
  id: "sensevoice",
  display_name: "SenseVoice",
  size_bytes: 240 * 1024 * 1024,
  url: "https://example.com/m",
  fits_memory: true,
};

function renderWizard(overrides: Partial<Parameters<typeof SetupWizard>[0]> = {}) {
  const props = { open: true, onClose: vi.fn(), onOpenSettings: vi.fn(), ...overrides };
  render(<SetupWizard {...props} />);
  return props;
}

describe("SetupWizard", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    localStorage.clear();
    mockMobile.value = false;
    mockIpc.pipeline.asrReady.mockReset().mockResolvedValue(false);
    mockIpc.whisper.list.mockReset().mockResolvedValue([[sensevoice, false]]);
    mockIpc.whisper.download.mockReset().mockResolvedValue(undefined);
    mockIpc.settings.set.mockReset().mockResolvedValue(undefined);
    mockIpc.app.networkInfo.mockReset().mockResolvedValue({ metered: false });
    mockIpc.ai.detectOllama.mockReset().mockResolvedValue(null);
    mockIpc.ai.lectureEstimate.mockReset().mockResolvedValue({
      tokens: {
        promptTokens: 90_000,
        cachedTokens: 0,
        completionTokens: 28_000,
        fromHistory: false,
        videos: 0,
      },
      costPerHourUsd: [0.06, null],
    });
    mockIpc.ai.listModels.mockReset().mockResolvedValue({ models: [] });
    mockIpc.ai.saveProfiles.mockReset().mockResolvedValue(undefined);
    mockIpc.ai.getProfiles.mockReset().mockResolvedValue([]);
    mockIpc.localLlm.status.mockReset().mockResolvedValue({ ...localStatus, supported: false });
    mockIpc.localLlm.download.mockReset().mockResolvedValue(undefined);
  });

  it("downloads SenseVoice and switches recognition to it", async () => {
    renderWizard();
    fireEvent.click(await screen.findByRole("button", { name: "下载并使用（240 MB）" }));
    await waitFor(() => expect(mockIpc.settings.set).toHaveBeenCalledWith("whisper_model", "sensevoice"));
    expect(mockIpc.whisper.download).toHaveBeenCalledWith("sensevoice");
    expect(mockIpc.settings.set).toHaveBeenCalledWith("asr_backend", "whisper");
    expect(await screen.findByText("已改用本机识别（SenseVoice）。")).toBeInTheDocument();
  });

  it("points to cloud recognition when the device can't run the local model", async () => {
    mockIpc.whisper.list.mockResolvedValue([[{ ...sensevoice, fits_memory: false }, false]]);
    const props = renderWizard();
    fireEvent.click(await screen.findByRole("button", { name: "去设置识别…" }));
    expect(props.onOpenSettings).toHaveBeenCalledWith("asr");
    expect(mockIpc.whisper.download).not.toHaveBeenCalled();
  });

  it("shows the hourly cost of each option and saves the checked key for every task", async () => {
    renderWizard();
    const options = await screen.findByRole("radiogroup", { name: "大模型" });
    await waitFor(() => expect(within(options).getByText("一小时课约 ¥0.40")).toBeInTheDocument());
    expect(within(options).getByText("查不到价格")).toBeInTheDocument();
    expect(screen.getByText(/粗估：一小时课约/)).toBeInTheDocument();

    const save = screen.getByRole("button", { name: "检查并保存" });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText("DeepSeek 的 API Key"), { target: { value: " sk-test " } });
    fireEvent.click(save);

    await waitFor(() => expect(mockIpc.ai.saveProfiles).toHaveBeenCalled());
    const [profile] = mockIpc.ai.listModels.mock.calls[0];
    expect(profile).toMatchObject({ base_url: "https://api.deepseek.com", model: "deepseek-flash" });
    expect(mockIpc.ai.listModels.mock.calls[0][1]).toBe("sk-test");
    const [profilesJson, routingJson, keys] = mockIpc.ai.saveProfiles.mock.calls[0];
    const saved = JSON.parse(profilesJson);
    expect(saved).toHaveLength(1);
    const routing = JSON.parse(routingJson);
    expect(routing.notes).toBe(saved[0].id);
    expect(routing.assistant).toBe(saved[0].id);
    expect(keys).toEqual({ [saved[0].id]: "sk-test" });
    expect(await screen.findByText("已保存，所有 AI 任务都用 deepseek-flash。")).toBeInTheDocument();
  });

  it("keeps the key and shows why when the check fails", async () => {
    mockIpc.ai.listModels.mockRejectedValue("HTTP 401 Unauthorized");
    renderWizard();
    fireEvent.change(await screen.findByLabelText("DeepSeek 的 API Key"), {
      target: { value: "sk-bad" },
    });
    fireEvent.click(screen.getByRole("button", { name: "检查并保存" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(mockIpc.ai.saveProfiles).not.toHaveBeenCalled();
    expect(screen.getByLabelText("DeepSeek 的 API Key")).toHaveValue("sk-bad");
  });

  it("offers a detected Ollama without a key", async () => {
    mockIpc.ai.detectOllama.mockResolvedValue(["qwen3:8b"]);
    mockIpc.ai.lectureEstimate.mockResolvedValue({
      tokens: { promptTokens: 1, cachedTokens: 0, completionTokens: 1, fromHistory: true, videos: 3 },
      costPerHourUsd: [0.06, 0.1, 0],
    });
    renderWizard();
    fireEvent.click(await screen.findByRole("radio", { name: /Ollama/ }));
    expect(screen.getByText("本机运行，不花钱")).toBeInTheDocument();
    expect(screen.queryByLabelText(/API Key/)).toBeNull();
    expect(screen.getByText(/按你最近处理过的 3 讲估算/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "检查并保存" }));
    await waitFor(() => expect(mockIpc.ai.saveProfiles).toHaveBeenCalled());
    expect(mockIpc.ai.saveProfiles.mock.calls[0][2]).toEqual({});
    expect(JSON.parse(mockIpc.ai.saveProfiles.mock.calls[0][0])[0].model).toBe("qwen3:8b");
  });

  it("offers the on-device model this computer can run, downloads it, then routes every task to it", async () => {
    mockIpc.localLlm.status.mockResolvedValue(localStatus);
    renderWizard();
    fireEvent.click(await screen.findByRole("radio", { name: /本机小模型/ }));
    expect(screen.getByText("Qwen3.5 4B · 2.6 GB")).toBeInTheDocument();
    expect(screen.queryByLabelText(/API Key/)).toBeNull();
    expect(screen.getByText(/只写章节、摘要、脑图；/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "下载并使用（2.6 GB）" }));
    await waitFor(() => expect(mockIpc.ai.saveProfiles).toHaveBeenCalled());
    expect(mockIpc.localLlm.download).toHaveBeenCalledWith("local:qwen3.5-4b");
    // 不拿 Key 去拉模型列表：没有地址可查。
    expect(mockIpc.ai.listModels).not.toHaveBeenCalled();
    const [profilesJson, routingJson, keys] = mockIpc.ai.saveProfiles.mock.calls[0];
    const [profile] = JSON.parse(profilesJson);
    expect(profile).toMatchObject({
      base_url: "http://127.0.0.1/coursepilot-local",
      model: "local:qwen3.5-4b",
      key_required: false,
    });
    expect(JSON.parse(routingJson).summary).toBe(profile.id);
    expect(keys).toEqual({});
    expect(await screen.findByText(/已保存：Qwen3.5 4B 先在这台电脑上写/)).toBeInTheDocument();
  });

  it("keeps models configured elsewhere while the on-device model was downloading", async () => {
    mockIpc.localLlm.status.mockResolvedValue(localStatus);
    let finish = () => {};
    mockIpc.localLlm.download.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    renderWizard();
    fireEvent.click(await screen.findByRole("radio", { name: /本机小模型/ }));
    fireEvent.click(screen.getByRole("button", { name: "下载并使用（2.6 GB）" }));
    // 下载中不给换选别的。
    await waitFor(() => expect(screen.getByRole("radio", { name: /DeepSeek/ })).toBeDisabled());
    cleanup();
    const online = { id: "online", name: "DeepSeek", kind: "openai", base_url: "https://api.deepseek.com", model: "m" };
    const routing = JSON.stringify({ summary: "online" });
    mockIpc.ai.getProfiles.mockResolvedValue([online]);
    mockIpc.settings.get.mockResolvedValue(routing);
    finish();
    await waitFor(() => expect(mockIpc.ai.saveProfiles).toHaveBeenCalled());
    const [profilesJson, savedRouting] = mockIpc.ai.saveProfiles.mock.calls[0];
    expect(JSON.parse(profilesJson)).toEqual([online, expect.objectContaining({ model: "local:qwen3.5-4b" })]);
    expect(savedRouting).toBe(routing);
  });

  it("doesn't save the on-device model when its download fails", async () => {
    mockIpc.localLlm.status.mockResolvedValue(localStatus);
    mockIpc.localLlm.download.mockRejectedValue("下载失败：网络中断");
    renderWizard();
    fireEvent.click(await screen.findByRole("radio", { name: /本机小模型/ }));
    fireEvent.click(screen.getByRole("button", { name: "下载并使用（2.6 GB）" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(mockIpc.ai.saveProfiles).not.toHaveBeenCalled();
  });

  it("leaves the on-device model out when this computer can't run it", async () => {
    mockIpc.localLlm.status.mockResolvedValue({ ...localStatus, recommendedTier: null });
    renderWizard();
    await screen.findByRole("radiogroup", { name: "大模型" });
    await waitFor(() => expect(mockIpc.localLlm.status).toHaveBeenCalled());
    expect(screen.queryByRole("radio", { name: /本机小模型/ })).toBeNull();
  });

  it("remembers it was shown when closed", async () => {
    const props = renderWizard();
    fireEvent.click(await screen.findByRole("button", { name: "完成" }));
    expect(props.onClose).toHaveBeenCalled();
    expect(localStorage.getItem("course-ai-setup-wizard-done")).toBe("1");
  });
});
