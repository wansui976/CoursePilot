import "@/i18n";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ChatGptAccount } from "./ChatGptAccount";

const { mockIpc, openUrl } = vi.hoisted(() => ({
  mockIpc: {
    chatgpt: {
      overview: vi.fn(),
      loginStart: vi.fn(),
      loginPoll: vi.fn(),
      loginCancel: vi.fn(),
      setBackground: vi.fn(),
      logout: vi.fn(),
    },
  },
  openUrl: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

const AUTH_URL = "https://auth.openai.com/api/accounts/authorize?state=st";
const signedOut = { account: null, background: false };
const account = { email: "student@example.com", planType: "plus", planGranted: true, expired: false };
const signedIn = { account, background: false };

describe("ChatGptAccount", () => {
  beforeEach(() => {
    for (const fn of Object.values(mockIpc.chatgpt)) fn.mockReset();
    mockIpc.chatgpt.loginCancel.mockResolvedValue(undefined);
    openUrl.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("says why the account could not be read and lets the user retry", async () => {
    mockIpc.chatgpt.overview.mockRejectedValueOnce(new Error("database is locked")).mockResolvedValue(signedIn);
    render(<ChatGptAccount />);
    // 还没读出来先占一行，不说「没登录」。
    expect(screen.getByRole("status", { name: "加载中…" })).toBeInTheDocument();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("资料库正忙");
    expect(alert).not.toHaveTextContent("database is locked");
    expect(screen.queryByRole("button", { name: "使用 ChatGPT 登录" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("student@example.com")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("signs in through the browser without a risk note and says the plan is in use", async () => {
    mockIpc.chatgpt.overview.mockResolvedValueOnce(signedOut).mockResolvedValue(signedIn);
    mockIpc.chatgpt.loginStart.mockResolvedValue({ id: "L1", url: AUTH_URL });
    mockIpc.chatgpt.loginPoll.mockResolvedValueOnce(null).mockResolvedValue(account);
    render(<ChatGptAccount />);

    const login = await screen.findByRole("button", { name: "使用 ChatGPT 登录" });
    // 官方接法：不写风险说明，也不用先勾「我了解」。
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    expect(login).toBeEnabled();

    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(login);
    expect(await screen.findByText("在浏览器里完成登录…")).toBeInTheDocument();
    expect(mockIpc.chatgpt.loginStart).toHaveBeenCalledWith("default");
    expect(openUrl).toHaveBeenCalledWith(AUTH_URL);
    expect(screen.getByText(AUTH_URL)).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100);
    });
    expect(mockIpc.chatgpt.loginPoll).toHaveBeenCalledWith("L1");
    expect(await screen.findByText("student@example.com")).toBeInTheDocument();
    expect(screen.getByText("Plus")).toBeInTheDocument();
    expect(screen.getByText(/已连接。之后用这份配置提问、生成都扣 ChatGPT 套餐额度/)).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "后台任务也用套餐" })).not.toBeChecked();
  });

  it("closes the callback port when cancelled", async () => {
    mockIpc.chatgpt.overview.mockResolvedValue(signedOut);
    mockIpc.chatgpt.loginStart.mockResolvedValue({ id: "L1", url: AUTH_URL });
    mockIpc.chatgpt.loginPoll.mockResolvedValue(null);
    render(<ChatGptAccount />);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(await screen.findByRole("button", { name: "使用 ChatGPT 登录" }));
    fireEvent.click(await screen.findByRole("button", { name: "取消" }));
    expect(mockIpc.chatgpt.loginCancel).toHaveBeenCalledWith("L1");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(mockIpc.chatgpt.loginPoll).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "使用 ChatGPT 登录" })).toBeInTheDocument();
  });

  it("offers another account when the browser signed in as someone else", async () => {
    mockIpc.chatgpt.overview.mockResolvedValue(signedOut);
    mockIpc.chatgpt.loginStart.mockResolvedValue({ id: "L1", url: AUTH_URL });
    mockIpc.chatgpt.loginPoll.mockRejectedValue("这次登录的是另一个 ChatGPT 账号。要换账号，请点「换个账号登录」");
    render(<ChatGptAccount />);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(await screen.findByRole("button", { name: "使用 ChatGPT 登录" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("登录没成功：这次登录的是另一个 ChatGPT 账号");
    mockIpc.chatgpt.loginStart.mockResolvedValue({ id: "L2", url: AUTH_URL });
    fireEvent.click(screen.getByRole("button", { name: "换个账号登录" }));
    await waitFor(() => expect(mockIpc.chatgpt.loginStart).toHaveBeenLastCalledWith("new_account"));
  });

  it("asks again for plan access when it was not granted", async () => {
    mockIpc.chatgpt.overview.mockResolvedValue({ account: { ...account, planGranted: false }, background: false });
    mockIpc.chatgpt.loginStart.mockResolvedValue({ id: "L1", url: AUTH_URL });
    mockIpc.chatgpt.loginPoll.mockResolvedValue(null);
    render(<ChatGptAccount />);
    expect(await screen.findByText("还没允许 CoursePilot 用套餐额度")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新授权" }));
    await waitFor(() => expect(mockIpc.chatgpt.loginStart).toHaveBeenCalledWith("consent"));
    expect(await screen.findByText("在浏览器里完成登录…")).toBeInTheDocument();
  });

  it("says when the sign-in expired", async () => {
    mockIpc.chatgpt.overview.mockResolvedValue({ account: { ...account, expired: true }, background: false });
    render(<ChatGptAccount />);
    expect(await screen.findByText("登录已失效")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新登录" })).toBeInTheDocument();
    expect(screen.queryByText("重新授权")).not.toBeInTheDocument();
  });

  it("only uses the plan for background work after it is switched on", async () => {
    mockIpc.chatgpt.overview.mockResolvedValue(signedIn);
    mockIpc.chatgpt.setBackground.mockResolvedValue(undefined);
    render(<ChatGptAccount />);
    const toggle = await screen.findByRole("switch", { name: "后台任务也用套餐" });
    fireEvent.click(toggle);
    await waitFor(() => expect(mockIpc.chatgpt.setBackground).toHaveBeenCalledWith(true));
    expect(toggle).toBeChecked();
  });

  it("opens the usage page and signs out, pointing to ChatGPT when revocation was not confirmed", async () => {
    mockIpc.chatgpt.overview.mockResolvedValueOnce(signedIn).mockResolvedValue(signedOut);
    mockIpc.chatgpt.logout.mockResolvedValue({ revoked: false });
    render(<ChatGptAccount />);
    fireEvent.click(await screen.findByRole("button", { name: "管理用量" }));
    expect(openUrl).toHaveBeenCalledWith("https://chatgpt.com/settings/usage");

    fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
    await waitFor(() => expect(mockIpc.chatgpt.logout).toHaveBeenCalled());
    expect(await screen.findByRole("button", { name: "使用 ChatGPT 登录" })).toBeInTheDocument();
    expect(screen.getByText(/OpenAI 那边没确认收回授权/)).toBeInTheDocument();
  });
});
