import "@/i18n";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { WorkBuddyAccount } from "./WorkBuddyAccount";

const { mockIpc, openUrl } = vi.hoisted(() => ({
  mockIpc: {
    workbuddy: {
      overview: vi.fn(),
      loginStart: vi.fn(),
      loginPoll: vi.fn(),
      checkin: vi.fn(),
      logout: vi.fn(),
    },
  },
  openUrl: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

const signedOut = { account: null, credits: null, creditsError: null, checkin: null, checkinError: null };
const signedIn = {
  account: { nickname: "小明", uidHint: "1447df8a", refreshExpiresAt: 0 },
  credits: { remain: 1707.34, total: 2800, used: 1092.66, expiresAt: "2026-12-20T09:26:28+08:00" },
  creditsError: null,
  checkin: { active: true, checkedInToday: false, streakDays: 23, dailyCredit: 100, endsAt: null },
  checkinError: null,
};

describe("WorkBuddyAccount", () => {
  beforeEach(() => {
    for (const fn of Object.values(mockIpc.workbuddy)) fn.mockReset();
    openUrl.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("only lets you sign in after acknowledging the risk, then waits for the browser", async () => {
    mockIpc.workbuddy.overview.mockResolvedValueOnce(signedOut).mockResolvedValue(signedIn);
    mockIpc.workbuddy.loginStart.mockResolvedValue({ state: "st", url: "https://www.codebuddy.cn/login?state=st" });
    mockIpc.workbuddy.loginPoll.mockResolvedValueOnce(null).mockResolvedValue(signedIn.account);
    render(<WorkBuddyAccount />);

    expect(await screen.findByRole("note")).toHaveTextContent("可能违反 WorkBuddy 的服务条款");
    const login = await screen.findByRole("button", { name: "登录 WorkBuddy" });
    expect(login).toBeDisabled();
    fireEvent.click(screen.getByLabelText("我了解上面的风险，自己承担"));
    expect(login).toBeEnabled();

    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(login);
    expect(await screen.findByText("在浏览器里确认登录…")).toBeInTheDocument();
    expect(openUrl).toHaveBeenCalledWith("https://www.codebuddy.cn/login?state=st");
    expect(screen.getByText("https://www.codebuddy.cn/login?state=st")).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100);
    });
    expect(mockIpc.workbuddy.loginPoll).toHaveBeenCalledTimes(2);
    expect(mockIpc.workbuddy.loginPoll).toHaveBeenCalledWith("st");
    expect(await screen.findByText("小明")).toBeInTheDocument();
    expect(screen.getByText("剩余 1,707.34 积分")).toBeInTheDocument();
    expect(screen.getByText(/最早一包 .*20.* 到期/)).toBeInTheDocument();
    // 登录了就不再每次展开都写一大段风险。
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });

  it("stops waiting when cancelled", async () => {
    mockIpc.workbuddy.overview.mockResolvedValue(signedOut);
    mockIpc.workbuddy.loginStart.mockResolvedValue({ state: "st", url: "https://www.codebuddy.cn/login?state=st" });
    mockIpc.workbuddy.loginPoll.mockResolvedValue(null);
    render(<WorkBuddyAccount />);
    fireEvent.click(await screen.findByLabelText("我了解上面的风险，自己承担"));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(screen.getByRole("button", { name: "登录 WorkBuddy" }));
    fireEvent.click(await screen.findByRole("button", { name: "取消" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(mockIpc.workbuddy.loginPoll).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "登录 WorkBuddy" })).toBeInTheDocument();
  });

  it("shows why sign-in failed", async () => {
    mockIpc.workbuddy.overview.mockResolvedValue(signedOut);
    mockIpc.workbuddy.loginStart.mockRejectedValue("连不上 WorkBuddy 的登录服务");
    render(<WorkBuddyAccount />);
    fireEvent.click(await screen.findByLabelText("我了解上面的风险，自己承担"));
    fireEvent.click(screen.getByRole("button", { name: "登录 WorkBuddy" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("登录没成功：连不上 WorkBuddy 的登录服务");
  });

  it("checks in only when clicked and signs out", async () => {
    mockIpc.workbuddy.overview
      .mockResolvedValueOnce(signedIn)
      .mockResolvedValueOnce({
        ...signedIn,
        checkin: { ...signedIn.checkin, checkedInToday: true, streakDays: 24 },
      })
      .mockResolvedValue(signedOut);
    mockIpc.workbuddy.checkin.mockResolvedValue({ claimed: true, credit: 100, status: null });
    mockIpc.workbuddy.logout.mockResolvedValue(undefined);
    render(<WorkBuddyAccount />);

    expect(await screen.findByText("今天能领 100 积分")).toBeInTheDocument();
    expect(mockIpc.workbuddy.checkin).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "签到" }));
    expect(await screen.findByText("领到 100 积分")).toBeInTheDocument();
    expect(screen.getByText("今天已签到 · 连签 24 天")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "签到" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
    await waitFor(() => expect(mockIpc.workbuddy.logout).toHaveBeenCalled());
    expect(await screen.findByRole("button", { name: "登录 WorkBuddy" })).toBeInTheDocument();
  });

  it("keeps the account visible when credits cannot be read", async () => {
    mockIpc.workbuddy.overview.mockResolvedValue({
      ...signedIn,
      credits: null,
      creditsError: "WorkBuddy 403",
      checkin: null,
    });
    render(<WorkBuddyAccount />);
    expect(await screen.findByText("小明")).toBeInTheDocument();
    expect(screen.getByText("积分查不到：WorkBuddy 403")).toBeInTheDocument();
  });
});
