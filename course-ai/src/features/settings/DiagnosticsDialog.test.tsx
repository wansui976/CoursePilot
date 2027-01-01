import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  diagnosticsReport: vi.fn(),
  saveDiagnostics: vi.fn(),
  openUrl: vi.fn(),
  save: vi.fn(),
  isMobile: vi.fn(),
  shareFile: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ({
  ipc: { app: { diagnosticsReport: mocks.diagnosticsReport, saveDiagnostics: mocks.saveDiagnostics } },
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: mocks.openUrl }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: mocks.save }));
vi.mock("@/lib/mobileFiles", () => ({ isMobile: mocks.isMobile, shareFile: mocks.shareFile }));

import { DiagnosticsDialog } from "./DiagnosticsDialog";

const REPORT = "# CoursePilot 诊断信息\n版本 0.7.0";

function open() {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DiagnosticsDialog onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}

describe("DiagnosticsDialog", () => {
  const writeText = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isMobile.mockReturnValue(false);
    mocks.diagnosticsReport.mockResolvedValue(REPORT);
    writeText.mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { userAgent: "test-agent", clipboard: { writeText } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("先摆出全文，复制的就是看到的这一份", async () => {
    open();
    expect(await screen.findByText(/版本 0\.7\.0/)).toBeInTheDocument();
    expect(mocks.diagnosticsReport.mock.calls[0][0]).toMatchObject({ language: "zh-CN", userAgent: "test-agent" });
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    expect(await screen.findByRole("button", { name: "已复制" })).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith(REPORT);
  });

  it("剪贴板不给用时把全文选上，说一句", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    open();
    await screen.findByText(/版本 0\.7\.0/);
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    expect(await screen.findByText("没能复制。全文已经选上，按一下复制就行。")).toBeInTheDocument();
    expect(window.getSelection()?.toString()).toContain("CoursePilot 诊断信息");
  });

  it("电脑上选位置存成文本；取消就不存", async () => {
    mocks.save.mockResolvedValueOnce(null).mockResolvedValueOnce("/home/me/桌面/诊断.txt");
    mocks.saveDiagnostics.mockResolvedValue("/home/me/桌面/诊断.txt");
    open();
    const button = await screen.findByRole("button", { name: "保存…" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(button).toBeEnabled());
    expect(mocks.saveDiagnostics).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(await screen.findByText("存好了：诊断.txt")).toBeInTheDocument();
    expect(mocks.saveDiagnostics).toHaveBeenCalledWith(REPORT, "/home/me/桌面/诊断.txt");
  });

  it("手机上走系统分享", async () => {
    mocks.isMobile.mockReturnValue(true);
    mocks.saveDiagnostics.mockResolvedValue("/data/exports/诊断.txt");
    open();
    const button = await screen.findByRole("button", { name: "分享…" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(mocks.shareFile).toHaveBeenCalledWith("/data/exports/诊断.txt", "text/plain"));
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("去反馈只打开页面，不把内容带过去", async () => {
    mocks.openUrl.mockResolvedValue(undefined);
    open();
    fireEvent.click(await screen.findByRole("button", { name: "去 GitHub 反馈" }));
    expect(mocks.openUrl).toHaveBeenCalledWith("https://github.com/wansui976/CoursePilot/issues/new");
  });

  it("没读成就写原因、能重试", async () => {
    mocks.diagnosticsReport.mockRejectedValueOnce("数据库打不开").mockResolvedValueOnce(REPORT);
    open();
    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    expect(await screen.findByText(/版本 0\.7\.0/)).toBeInTheDocument();
  });
});
