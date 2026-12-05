import "@/i18n";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { MindmapPanel } from "./MindmapPanel";
import { useTheme } from "@/stores/theme";

const { mockSetData, mockFit, mockRescale, mockCreate, mockTransform, mockIpc } =
  vi.hoisted(() => {
    const mockSetData = vi.fn();
    const mockFit = vi.fn();
    const mockRescale = vi.fn();
    const mockCreate = vi.fn(() => ({
      setData: mockSetData,
      fit: mockFit,
      rescale: mockRescale,
    }));
    const mockTransform = vi.fn(() => ({ root: { id: "root" } }));
    return {
      mockSetData,
      mockFit,
      mockRescale,
      mockCreate,
      mockTransform,
      mockIpc: {
        ai: {
          getMindmap: vi.fn(),
          saveMindmap: vi.fn(),
          generate: vi.fn(),
        },
      },
    };
  });

vi.mock("markmap-lib", () => ({
  Transformer: vi.fn(function Transformer() {
    return {
      transform: mockTransform,
    };
  }),
}));

vi.mock("markmap-view", () => ({
  Markmap: {
    create: mockCreate,
  },
}));

vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
const { confirmMock } = vi.hoisted(() => ({ confirmMock: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: confirmMock }));

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MindmapPanel videoId="video-1" />
    </QueryClientProvider>,
  );
}

describe("MindmapPanel", () => {
  beforeEach(() => {
    localStorage.clear();
    useTheme.getState().setPref("dark");
    mockSetData.mockClear();
    mockFit.mockClear();
    mockRescale.mockClear();
    mockCreate.mockClear();
    mockTransform.mockClear();
    mockIpc.ai.getMindmap.mockReset().mockResolvedValue("# 根\n- 子节点");
    mockIpc.ai.saveMindmap.mockReset().mockResolvedValue(undefined);
    mockIpc.ai.generate.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    useTheme.getState().setPref("light");
  });

  it("applies the dark markmap theme in dark mode", async () => {
    const { container } = renderPanel();

    expect(container.firstElementChild).toHaveClass("markmap-dark");

    await waitFor(() => {
      expect(mockCreate).toHaveBeenCalled();
      expect(mockTransform).toHaveBeenCalledWith("# 根\n- 子节点");
      expect(mockSetData).toHaveBeenCalled();
      expect(mockFit).toHaveBeenCalled();
    });
  });

  it("还没有脑图时也给得出生成按钮", async () => {
    // 空状态的文案一直写着「也可点右下角生成」，而这个面板从来没挂过那组按钮——
    // 恰恰是最需要它的时候没有。
    mockIpc.ai.getMindmap.mockResolvedValue(null);
    renderPanel();

    expect(await screen.findByText(/还没有脑图/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "生成" }));

    await waitFor(() =>
      expect(mockIpc.ai.generate).toHaveBeenCalledWith("video-1", "mindmap"),
    );
  });

  it("生成成功后脑图当场画出来，不用切走再切回来", async () => {
    mockIpc.ai.getMindmap.mockResolvedValueOnce(null);
    renderPanel();
    await screen.findByText(/还没有脑图/);

    mockIpc.ai.getMindmap.mockResolvedValue("# 新根\n- 新节点");
    fireEvent.click(screen.getByRole("button", { name: "生成" }));

    // 生成完要让这条查询失效，否则库里已经有图了，界面还停在空状态。
    await waitFor(() => expect(mockTransform).toHaveBeenCalledWith("# 新根\n- 新节点"));
    expect(mockSetData).toHaveBeenCalled();
  });

  it("有图时按钮是「重新生成」，不是「生成」", async () => {
    renderPanel();

    expect(await screen.findByRole("button", { name: "重新生成" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "生成" })).not.toBeInTheDocument();
  });

  it("已有脑图时重新生成先确认，取消就不动（手动改过的地方会被换掉）", async () => {
    confirmMock.mockReset().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    mockIpc.ai.generate.mockReset().mockResolvedValue(undefined);
    renderPanel();
    const regenerate = await screen.findByRole("button", { name: "重新生成" });
    fireEvent.click(regenerate);
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(confirmMock.mock.calls[0][0]).toContain("手动改过");
    expect(mockIpc.ai.generate).not.toHaveBeenCalled();
    fireEvent.click(regenerate);
    await waitFor(() => expect(mockIpc.ai.generate).toHaveBeenCalled());
  });

  it("生成失败要说出来，而不是按钮转一圈就没了", async () => {
    mockIpc.ai.getMindmap.mockResolvedValue(null);
    mockIpc.ai.generate.mockRejectedValueOnce(new Error("模型没配好"));
    renderPanel();

    await screen.findByText(/还没有脑图/);
    fireEvent.click(screen.getByRole("button", { name: "生成" }));

    expect(await screen.findByText(/模型没配好/)).toBeInTheDocument();
  });

  it("edits the generated markdown and saves it back into the panel", async () => {
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "编辑脑图" }));
    const editor = screen.getByLabelText("脑图 Markdown");
    expect(editor).toHaveValue("# 根\n- 子节点");

    fireEvent.change(editor, { target: { value: "# 根\n- 改过的节点" } });
    // 保存后查询会重新取一次；让 mock 返回刚存下的内容，画布随之重画。
    mockIpc.ai.getMindmap.mockResolvedValue("# 根\n- 改过的节点");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() =>
      expect(mockIpc.ai.saveMindmap).toHaveBeenCalledWith("video-1", "# 根\n- 改过的节点"),
    );
    await waitFor(() =>
      expect(mockTransform).toHaveBeenCalledWith("# 根\n- 改过的节点"),
    );
    expect(screen.queryByLabelText("脑图 Markdown")).not.toBeInTheDocument();
  });

  it("cancelling the editor keeps the original mind map untouched", async () => {
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "编辑脑图" }));
    fireEvent.change(screen.getByLabelText("脑图 Markdown"), {
      target: { value: "# 丢了\n- 不保存" },
    });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    expect(mockIpc.ai.saveMindmap).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("脑图 Markdown")).not.toBeInTheDocument();
    expect(mockTransform).toHaveBeenCalledWith("# 根\n- 子节点");
  });

  it("shows a retryable read error instead of the empty state or generation entry", async () => {
    mockIpc.ai.getMindmap
      .mockRejectedValueOnce(new Error("脑图读取失败"))
      .mockResolvedValueOnce(null);

    renderPanel();

    expect(await screen.findByRole("alert")).toHaveTextContent("脑图读取失败");
    expect(screen.queryByText(/还没有脑图/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "生成" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    await waitFor(() => expect(mockIpc.ai.getMindmap).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/还没有脑图/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "生成" })).toBeInTheDocument();
  });
});
