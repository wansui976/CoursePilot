import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ImportRepair } from "./ImportRepair";
import { repairImport } from "./repairImport";

const mocks = vi.hoisted(() => ({
  choose: vi.fn(), storage: vi.fn(), ready: vi.fn(), clear: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ({ ipc: {
  assistant: { repairImport: mocks.choose },
  app: { storageUsage: mocks.storage },
  pipeline: { asrReady: mocks.ready },
} }));
vi.mock("@/lib/importProbeCache", () => ({ clearImportProbeCache: mocks.clear }));
vi.mock("@/lib/platform", () => ({ isAndroid: () => true, isIOS: () => false }));

describe("导入助手", () => {
  beforeEach(() => vi.resetAllMocks());

  it("等待用户同意，暂不时不调用模型和修复工具", () => {
    const retry = vi.fn();
    render(<ImportRepair source="local" error="audio read failure" retry={retry} />);
    fireEvent.click(screen.getByRole("button", { name: "暂不" }));
    expect(screen.queryByRole("button", { name: "AI 自动修复" })).toBeNull();
    expect(mocks.choose).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });

  it("模型只收到枚举信号，选用刷新工具后只重试一次", async () => {
    const retry = vi.fn();
    mocks.choose.mockResolvedValue("refresh");
    const error = "extract https://media.example/path?token=secret /private/Alice.mp4";
    render(<ImportRepair source="bilibili" error={error} retry={retry} />);
    const button = screen.getByRole("button", { name: "AI 自动修复" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
    expect(mocks.choose).toHaveBeenCalledTimes(1);
    expect(mocks.choose).toHaveBeenCalledWith("bilibili", ["android", "extract", "http"],
      ["retry", "manual", "storage", "refresh", "network"], null);
    expect(mocks.clear).toHaveBeenCalledOnce();
  });

  it("取消后丢弃返回的动作", async () => {
    let resolve!: (choice: string) => void;
    mocks.choose.mockReturnValue(new Promise<string>((done) => { resolve = done; }));
    const retry = vi.fn();
    const dialog = render(<ImportRepair source="local" error="copy failure" retry={retry} />);
    fireEvent.click(screen.getByRole("button", { name: "AI 自动修复" }));
    dialog.unmount();
    await act(async () => resolve("retry"));
    expect(retry).not.toHaveBeenCalled();
  });

  it("存储、权限、语音识别和网络中断优先走本机工具", async () => {
    const retry = vi.fn();
    const repick = vi.fn();
    const { signal } = new AbortController();
    mocks.storage.mockResolvedValue({ total_bytes: 123 });
    mocks.ready.mockResolvedValue(false);
    expect(await repairImport({ source: "local", error: "ENOSPC", retry }, signal))
      .toEqual({ action: "storage", bytes: 123 });
    await repairImport({ source: "local", error: "EACCES", retry, repick }, signal);
    expect(repick).toHaveBeenCalledOnce();
    expect(await repairImport({ source: "processing", stage: "asr", error: "failed", retry }, signal))
      .toEqual({ action: "asr" });
    expect(retry).not.toHaveBeenCalled();
    await repairImport({ source: "remote", error: "connection reset", retry }, signal);
    expect(mocks.clear).toHaveBeenCalledOnce();
    expect(retry).toHaveBeenCalledOnce();
    expect(mocks.choose).not.toHaveBeenCalled();
  });

  it("没有模型或返回越权指令时只调用本任务的重试", async () => {
    const retry = vi.fn();
    const { signal } = new AbortController();
    mocks.choose.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce("delete");
    for (let i = 0; i < 2; i++) {
      await repairImport({ source: "folder", error: "video metadata", retry }, signal);
    }
    expect(mocks.choose).toHaveBeenCalledTimes(2);
    expect(retry).toHaveBeenCalledTimes(2);
  });
});
