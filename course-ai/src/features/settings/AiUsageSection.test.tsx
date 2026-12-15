import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { AiUsageSection } from "./AiUsageSection";
import { VideoAiUsage } from "@/features/workspace/VideoAiUsage";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    aiUsage: { summary: vi.fn(), video: vi.fn(), providerBalances: vi.fn() },
    settings: { get: vi.fn(), set: vi.fn() },
  },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

const row = (key: string, name: string | null, costUsd: number, extra = {}) => ({
  key,
  name,
  calls: 3,
  promptTokens: 120_000,
  cachedTokens: 90_000,
  completionTokens: 8_000,
  costUsd,
  unpricedCalls: 0,
  ...extra,
});

describe("AiUsageSection", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    mockIpc.settings.get.mockReset().mockResolvedValue("5");
    mockIpc.settings.set.mockReset().mockResolvedValue(undefined);
    mockIpc.aiUsage.providerBalances.mockReset().mockResolvedValue([]);
    mockIpc.aiUsage.summary.mockReset().mockResolvedValue({
      sinceMs: 0,
      total: row("", null, 0.42, { unpricedCalls: 2 }),
      byLabel: [row("notes", null, 0.3), row("correction", null, 0.12)],
      byModel: [row("deepseek-flash", null, 0.42)],
      byCourse: [row("c1", "机器学习导论", 0.4), row("", null, 0.02)],
      monthCostUsd: 0.42,
      budgetUsd: 5,
    });
  });

  it("shows this month against the budget, broken down by task, course and model", async () => {
    render(<AiUsageSection />);
    expect(await screen.findByText("¥2.80")).toBeInTheDocument();
    expect(screen.getByText("/ ¥33.30")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "本月" })).toHaveAttribute("aria-valuenow", "8");
    // 用途显示成中文名，不是内部的 label；token 明细在悬停提示里。
    const notes = await screen.findByText("笔记");
    expect(notes.closest("li")).toHaveAttribute("title", expect.stringContaining("缓存命中 75%"));
    expect(screen.getByText("字幕纠错")).toBeInTheDocument();
    // 一次只显示一张表：切到「课程」「模型」。
    expect(screen.queryByText("机器学习导论")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "课程" }));
    expect(screen.getByText("机器学习导论")).toBeInTheDocument();
    expect(screen.getByText("其他（助手、未归属）")).toBeInTheDocument();
    expect(screen.queryByText("笔记")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "模型" }));
    expect(screen.getByText("deepseek-flash")).toBeInTheDocument();
    expect(screen.getByText("2 次调用查不到价格，未计入")).toBeInTheDocument();
  });

  it("hides the balance rows when no official provider profile is set up", async () => {
    render(<AiUsageSection />);
    await screen.findByText("¥2.80");
    expect(mockIpc.aiUsage.providerBalances).toHaveBeenCalled();
    expect(screen.queryByLabelText("账户余额")).not.toBeInTheDocument();
  });

  it("shows each provider's balance with its granted part, and warns when one has run out", async () => {
    mockIpc.aiUsage.providerBalances.mockResolvedValue([
      {
        vendor: "deepseek",
        profileName: "DeepSeek",
        isAvailable: true,
        balances: [{ currency: "CNY", total: "110.00", granted: "10.00", toppedUp: "100.00" }],
        error: null,
      },
      {
        vendor: "openrouter",
        profileName: "OpenRouter",
        isAvailable: true,
        balances: [{ currency: "USD", total: "6.75", granted: null, toppedUp: null }],
        error: null,
      },
      {
        vendor: "moonshot",
        profileName: "Kimi",
        isAvailable: false,
        balances: [{ currency: "CNY", total: "-0.50", granted: "0.00", toppedUp: "-0.50" }],
        error: null,
      },
    ]);
    render(<AiUsageSection />);
    expect(await screen.findByText("DeepSeek")).toBeInTheDocument();
    // 赠送的部分在悬停提示里。
    expect(screen.getByText("¥110.00")).toHaveAttribute("title", "含赠送 ¥10.00");
    // 接口给美元就写美元，不换算。
    expect(screen.getByText("OpenRouter")).toBeInTheDocument();
    expect(screen.getByText("$6.75")).toBeInTheDocument();
    expect(screen.getByText("Kimi")).toBeInTheDocument();
    expect(screen.getByText("余额不足")).toBeInTheDocument();
  });

  it("names the profile when one provider has several accounts", async () => {
    const account = (profileName: string, total: string) => ({
      vendor: "siliconflow",
      profileName,
      isAvailable: true,
      balances: [{ currency: "CNY", total, granted: null, toppedUp: null }],
      error: null,
    });
    mockIpc.aiUsage.providerBalances.mockResolvedValue([account("实验室", "20.00"), account("自己的", "3.00")]);
    render(<AiUsageSection />);
    expect(await screen.findByText("SiliconFlow · 实验室")).toBeInTheDocument();
    expect(screen.getByText("SiliconFlow · 自己的")).toBeInTheDocument();
  });

  it("writes WorkBuddy as credits, not money, and says when they run out", async () => {
    const credits = (total: string, isAvailable: boolean) => ({
      vendor: "workbuddy",
      profileName: "WorkBuddy 积分",
      isAvailable,
      balances: [{ currency: "credits", total, granted: null, toppedUp: null }],
      error: null,
    });
    mockIpc.aiUsage.providerBalances.mockResolvedValue([credits("1707.34", true)]);
    const { unmount } = render(<AiUsageSection />);
    expect(await screen.findByText("WorkBuddy")).toBeInTheDocument();
    // 和账号卡同一种写法：千分位、最多两位小数。
    expect(screen.getByText("1,707.34 积分")).toBeInTheDocument();
    unmount();

    mockIpc.aiUsage.providerBalances.mockResolvedValue([credits("0.00", false)]);
    render(<AiUsageSection />);
    expect(await screen.findByText("积分用完了")).toBeInTheDocument();
  });

  it("shows a failed lookup on its own row without hiding the others or the spend", async () => {
    mockIpc.aiUsage.providerBalances.mockResolvedValue([
      {
        vendor: "deepseek",
        profileName: "DeepSeek",
        isAvailable: false,
        balances: [],
        error: "查询 DeepSeek 余额失败（HTTP 401）",
      },
      {
        vendor: "siliconflow",
        profileName: "硅基流动",
        isAvailable: true,
        balances: [{ currency: "CNY", total: "88.88", granted: "0.88", toppedUp: "88.00" }],
        error: null,
      },
    ]);
    render(<AiUsageSection />);
    expect(await screen.findByText("查询 DeepSeek 余额失败（HTTP 401）")).toBeInTheDocument();
    expect(screen.getByText("¥88.88")).toBeInTheDocument();
    expect(screen.getByText("¥2.80")).toBeInTheDocument();
  });

  it("shows a failed balance command in one row without hiding the spend", async () => {
    mockIpc.aiUsage.providerBalances.mockRejectedValue("读不了模型配置");
    render(<AiUsageSection />);
    expect(await screen.findByText("读不了模型配置")).toBeInTheDocument();
    expect(screen.getByText("账户余额")).toBeInTheDocument();
    expect(screen.getByText("¥2.80")).toBeInTheDocument();
  });

  it("saves the budget, and clearing it means no limit", async () => {
    render(<AiUsageSection />);
    // 中文界面按人民币填：存进去的还是美元（后端拿它和按美元记的花费比）。
    const input = await screen.findByLabelText("月预算（元）");
    await waitFor(() => expect(input).toHaveValue(33.3));
    fireEvent.change(input, { target: { value: "66.6" } });
    fireEvent.blur(input);
    await waitFor(() => expect(mockIpc.settings.set).toHaveBeenCalledWith("ai_monthly_budget_usd", "10"));
    fireEvent.change(input, { target: { value: "-3" } });
    fireEvent.blur(input);
    await waitFor(() => expect(mockIpc.settings.set).toHaveBeenCalledWith("ai_monthly_budget_usd", ""));
  });

  it("英文界面用美元显示、按美元填预算", async () => {
    await i18n.changeLanguage("en");
    try {
      render(<AiUsageSection />);
      expect(await screen.findByText("$0.42")).toBeInTheDocument();
      expect(screen.getByText("of $5.00")).toBeInTheDocument();
      const input = screen.getByLabelText("Monthly budget (USD)");
      await waitFor(() => expect(input).toHaveValue(5));
      fireEvent.change(input, { target: { value: "12.5" } });
      fireEvent.blur(input);
      await waitFor(() => expect(mockIpc.settings.set).toHaveBeenCalledWith("ai_monthly_budget_usd", "12.5"));
    } finally {
      await i18n.changeLanguage("zh-CN");
    }
  });
});

describe("VideoAiUsage", () => {
  const wrap = (ui: React.ReactElement) =>
    render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

  it("shows what this lecture's AI processing cost", async () => {
    await i18n.changeLanguage("zh-CN");
    mockIpc.aiUsage.video.mockResolvedValue(row("", null, 0.0123));
    wrap(<VideoAiUsage videoId="v1" />);
    expect(await screen.findByText(/AI 处理：约 ¥0\.08 · /)).toBeInTheDocument();
  });

  it("stays hidden until something was recorded", async () => {
    mockIpc.aiUsage.video.mockResolvedValue({ ...row("", null, 0), calls: 0 });
    const { container } = wrap(<VideoAiUsage videoId="v2" />);
    await waitFor(() => expect(mockIpc.aiUsage.video).toHaveBeenCalledWith("v2"));
    expect(container).toBeEmptyDOMElement();
  });
});
