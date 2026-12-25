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

const PACKAGES = ["numpy", "pandas", "matplotlib"];
const status = (installed: boolean, packages: string[] = []): CodeRuntimeStatus => ({
  supported: true,
  pythonInstalled: installed,
  pythonVersion: "3.14",
  pythonDownloadSize: 6_487_361,
  pythonSizeOnDisk: installed ? 13_600_000 : 0,
  pythonDownloading: false,
  packages: PACKAGES.map((name) => ({ name, version: "1", installed: packages.includes(name) })),
  packagesDownloadSize: 5_800_000 * (PACKAGES.length - packages.length),
  packagesSizeOnDisk: 5_800_000 * packages.length,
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
    expect(screen.getAllByText("还没下载")).toHaveLength(2);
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
    await waitFor(() => expect(screen.getAllByText("还没下载")).toHaveLength(2));
    expect(mocks.removePython).toHaveBeenCalledWith(false);
  });

  it("几个包：环境没下的一起下；下了几个写哪几个；只删包，环境留着", async () => {
    act(() => useCodeRuntime.setState({ status: status(false) }));
    render(<CodeRuntimeGroup />);
    mocks.downloadPython.mockResolvedValue(undefined);
    mocks.status.mockResolvedValue(status(true, ["numpy"]));
    // 5.8 × 3 + 6.5 MB。
    fireEvent.click(screen.getByRole("button", { name: "下载 23 MB" }));
    expect(await screen.findByText("numpy · 6 MB")).toBeInTheDocument();
    expect(mocks.downloadPython).toHaveBeenCalledWith(PACKAGES);

    act(() => useCodeRuntime.setState({ progress: 0.5 }));
    expect(screen.getByText("下载中 50%")).toBeInTheDocument();
    expect(screen.getByText(/^Python 3.14/)).toBeInTheDocument();
    act(() => useCodeRuntime.setState({ progress: null }));

    mocks.status.mockResolvedValue(status(true, PACKAGES));
    fireEvent.click(screen.getByRole("button", { name: /^下载/ }));
    await waitFor(() => expect(mocks.downloadPython).toHaveBeenLastCalledWith(["pandas", "matplotlib"]));
    await waitFor(() => expect(screen.queryByRole("button", { name: /^下载/ })).not.toBeInTheDocument());

    mocks.confirm.mockResolvedValueOnce(true);
    mocks.removePython.mockResolvedValue(undefined);
    fireEvent.click(screen.getAllByRole("button", { name: "删除" })[1]);
    await waitFor(() => expect(mocks.removePython).toHaveBeenCalledWith(true));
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
