import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { CodeRuntimeStatus } from "@/lib/ipc";
import { useCodeRuntime } from "@/stores/codeRuntime";
import { CodeRuntimeGroup } from "./CodeRuntimeGroup";

const mocks = vi.hoisted(() => ({ status: vi.fn(), downloadPython: vi.fn(), removePython: vi.fn(), confirm: vi.fn() }));
vi.mock("@/lib/ipc", () => ({ ipc: { code: mocks } }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: mocks.confirm }));

const status = (installed: boolean): CodeRuntimeStatus => ({
  supported: true,
  pythonInstalled: installed,
  pythonVersion: "3.14",
  pythonDownloadSize: 6_487_361,
  pythonSizeOnDisk: installed ? 13_600_000 : 0,
  pythonDownloading: false,
});

describe("设置里的 Python 运行环境", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    vi.clearAllMocks();
    useCodeRuntime.setState({ status: null, progress: null, error: null });
  });

  it("跑不了代码的设备上整组不出", async () => {
    mocks.status.mockResolvedValue({ ...status(false), supported: false });
    const { container } = render(<CodeRuntimeGroup />);
    await waitFor(() => expect(mocks.status).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("没下的给下载，写进度；下好了写版本和大小，确认后才删", async () => {
    act(() => useCodeRuntime.setState({ status: status(false) }));
    render(<CodeRuntimeGroup />);
    expect(screen.getByText("还没下载")).toBeInTheDocument();
    let finish = () => {};
    mocks.downloadPython.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    mocks.status.mockResolvedValue(status(true));
    fireEvent.click(screen.getByRole("button", { name: "下载 6 MB" }));
    act(() => useCodeRuntime.setState({ progress: 0.42 }));
    expect(screen.getByText("下载中 42%")).toBeInTheDocument();
    finish();
    expect(await screen.findByText("Python 3.14 · 13 MB")).toBeInTheDocument();
    mocks.confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled());
    expect(mocks.removePython).not.toHaveBeenCalled();
    mocks.confirm.mockResolvedValueOnce(true);
    mocks.removePython.mockResolvedValue(undefined);
    mocks.status.mockResolvedValue(status(false));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(await screen.findByText("还没下载")).toBeInTheDocument();
  });

  it("下载失败写原因，还能再点", async () => {
    act(() => useCodeRuntime.setState({ status: status(false) }));
    render(<CodeRuntimeGroup />);
    mocks.downloadPython.mockRejectedValue(new Error("网络断了"));
    fireEvent.click(screen.getByRole("button", { name: "下载 6 MB" }));
    expect(await screen.findByText("网络断了")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "下载 6 MB" })).toBeEnabled();
  });
});
