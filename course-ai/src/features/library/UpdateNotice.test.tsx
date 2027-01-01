import "@/i18n";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { checkUpdate, updaterCheck, updaterInstall, openUrl, progress } = vi.hoisted(() => ({
  checkUpdate: vi.fn(),
  updaterCheck: vi.fn(),
  updaterInstall: vi.fn(),
  openUrl: vi.fn(),
  progress: { emit: null as null | ((payload: unknown) => void) },
}));
vi.mock("@/lib/ipc", () => ({ ipc: { app: { checkUpdate, updaterCheck, updaterInstall } } }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_name: string, handler: (event: { payload: unknown }) => void) => {
    progress.emit = (payload) => handler({ payload });
    return () => {};
  }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: vi.fn(async () => true) }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: () => Promise.resolve("0.3.4") }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

import { resetAutoCheckForTests, useUpdate } from "@/lib/updateCheck";
import { UpdateNotice } from "./UpdateNotice";

const RELEASE_PAGE = "https://github.com/wansui976/CoursePilot/releases/tag/v0.3.5";

describe("UpdateNotice", () => {
  beforeEach(() => {
    localStorage.clear();
    checkUpdate.mockReset();
    updaterCheck.mockReset().mockResolvedValue(null);
    updaterInstall.mockReset();
    openUrl.mockReset();
    useUpdate.setState({ result: null, ignored: null });
    resetAutoCheckForTests();
  });

  it("有新版本时提示，点「查看更新」打开发布页", async () => {
    checkUpdate.mockResolvedValue({ current: "0.3.4", latest: "0.3.5", newer: true, url: RELEASE_PAGE });
    render(<UpdateNotice />);

    expect(await screen.findByText("CoursePilot 0.3.5 已发布")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看更新" }));
    expect(openUrl).toHaveBeenCalledWith(RELEASE_PAGE);
  });

  it("「不再提示这个版本」之后就不显示了，下次启动也不显示", async () => {
    checkUpdate.mockResolvedValue({ current: "0.3.4", latest: "0.3.5", newer: true, url: RELEASE_PAGE });
    const { unmount } = render(<UpdateNotice />);
    fireEvent.click(await screen.findByRole("button", { name: "不再提示这个版本" }));
    expect(screen.queryByText("CoursePilot 0.3.5 已发布")).not.toBeInTheDocument();
    expect(localStorage.getItem("course-ai-update-ignored")).toBe("0.3.5");

    unmount();
    resetAutoCheckForTests();
    render(<UpdateNotice />);
    await vi.waitFor(() => expect(checkUpdate).toHaveBeenCalled());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("已是最新版本时什么都不显示", async () => {
    checkUpdate.mockResolvedValue({ current: "0.3.4", latest: "0.3.4", newer: false, url: RELEASE_PAGE });
    render(<UpdateNotice />);
    await vi.waitFor(() => expect(checkUpdate).toHaveBeenCalled());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("有签过名的更新包时给「立即更新」：下载有进度，装完重启", async () => {
    checkUpdate.mockResolvedValue({ current: "0.3.4", latest: "0.3.5", newer: true, url: RELEASE_PAGE });
    updaterCheck.mockResolvedValue({ version: "0.3.5", current: "0.3.4" });
    let finish!: () => void;
    updaterInstall.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    render(<UpdateNotice />);
    fireEvent.click(await screen.findByRole("button", { name: "立即更新" }));
    await waitFor(() => expect(updaterInstall).toHaveBeenCalled());
    progress.emit?.({ downloaded: 25, total: 100 });
    expect(await screen.findByText("正在下载 25%")).toBeInTheDocument();
    finish();
  });

  it("更新包比上次查到的版本还新时照样能装，写真正会装上的版本", async () => {
    checkUpdate.mockResolvedValue({ current: "0.3.4", latest: "0.3.5", newer: true, url: RELEASE_PAGE });
    updaterCheck.mockResolvedValue({ version: "0.3.6", current: "0.3.4" });
    render(<UpdateNotice />);
    expect(await screen.findByRole("button", { name: "立即更新" })).toBeInTheDocument();
    expect(screen.getByText("CoursePilot 0.3.6 已发布")).toBeInTheDocument();
  });

  it("查更新包时网络不通：写明原因，点「重试」查到了就给「立即更新」", async () => {
    checkUpdate.mockResolvedValue({ current: "0.3.4", latest: "0.3.5", newer: true, url: RELEASE_PAGE });
    updaterCheck.mockRejectedValueOnce(
      new Error("检查更新失败：network: error sending request for url (https://github.com/x/releases/latest/download/latest.json)"),
    );
    render(<UpdateNotice />);
    expect(await screen.findByText(/暂时不能直接更新：网络连接失败/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "查看更新" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "立即更新" })).not.toBeInTheDocument();

    updaterCheck.mockResolvedValue({ version: "0.3.5", current: "0.3.4" });
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("button", { name: "立即更新" })).toBeInTheDocument();
    expect(screen.queryByText(/暂时不能直接更新/)).not.toBeInTheDocument();
  });

  describe("自动再查", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      checkUpdate.mockResolvedValue({ current: "0.3.4", latest: "0.3.5", newer: true, url: RELEASE_PAGE });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

    it("网络恢复后不用点，按钮自己出来", async () => {
      updaterCheck.mockRejectedValueOnce(new Error("network: connect"));
      updaterCheck.mockResolvedValue({ version: "0.3.5", current: "0.3.4" });
      render(<UpdateNotice />);
      await pass(100);
      expect(screen.getByText(/暂时不能直接更新/)).toBeInTheDocument();
      await pass(5_000);
      expect(screen.getByRole("button", { name: "立即更新" })).toBeInTheDocument();
    });

    it("更新包还没传好时隔十分钟才再查；一直查不到就停，不会没完没了", async () => {
      render(<UpdateNotice />);
      await pass(100);
      expect(screen.getByText(/更新包还没传好/)).toBeInTheDocument();
      await pass(9 * 60_000);
      expect(updaterCheck).toHaveBeenCalledTimes(1);
      await pass(60_000);
      expect(updaterCheck).toHaveBeenCalledTimes(2);
      await pass(24 * 60 * 60_000);
      expect(updaterCheck).toHaveBeenCalledTimes(3);
    });

    it("离开首页就不再查", async () => {
      updaterCheck.mockRejectedValue(new Error("network: connect"));
      const { unmount } = render(<UpdateNotice />);
      await pass(100);
      unmount();
      await pass(60_000);
      expect(updaterCheck).toHaveBeenCalledTimes(1);
    });
  });

  it("自动更新失败时说清楚，还能去发布页手动下载", async () => {
    checkUpdate.mockResolvedValue({ current: "0.3.4", latest: "0.3.5", newer: true, url: RELEASE_PAGE });
    updaterCheck.mockResolvedValue({ version: "0.3.5", current: "0.3.4" });
    updaterInstall.mockRejectedValue(new Error("signature mismatch"));
    render(<UpdateNotice />);
    fireEvent.click(await screen.findByRole("button", { name: "立即更新" }));
    expect(await screen.findByText(/自动更新没成功/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "查看更新" })).toBeEnabled();
  });
});
