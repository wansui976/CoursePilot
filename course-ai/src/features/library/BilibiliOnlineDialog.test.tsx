import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { OnlineVideo } from "@/lib/ipc";
import { usePlayer } from "@/stores/player";
import { BilibiliOnlineDialog } from "./BilibiliOnlineDialog";
import { ImportOptionsContext } from "./importStages";

const { mockIpc, login } = vi.hoisted(() => ({
  mockIpc: {
    videos: { list: vi.fn() },
    onlineStudy: { list: vi.fn(), resolveShort: vi.fn(), createLecture: vi.fn() },
    downloads: { enqueue: vi.fn() },
    settings: { get: vi.fn(() => Promise.resolve(null)) },
  },
  login: { done: () => {} },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("./BilibiliQrLogin", () => ({
  BilibiliQrLogin: ({ onLoggedIn }: { onLoggedIn: () => void }) => {
    login.done = onLoggedIn;
    return <div data-testid="qr" />;
  },
}));

const URL_1 = "https://www.bilibili.com/video/BV1xx411c7mD";
const lecture = {
  id: "v9",
  course_id: "c1",
  title: "三视图",
  source_type: "bilibili",
  source_uri: URL_1,
  file_path: "",
  processed_status: "done",
};
const saved = (p: number, title: string, updatedAt = p): OnlineVideo => ({
  id: `c1:BV1xx411c7mD:${p}`,
  course_id: "c1",
  url: `${URL_1}${p > 1 ? `?p=${p}` : ""}`,
  title,
  start_ms: null,
  notes: [],
  created_at: p,
  updated_at: updatedAt,
});

function renderDialog(props: Partial<Parameters<typeof BilibiliOnlineDialog>[0]> = {}) {
  const onClose = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <ImportOptionsContext.Provider value={{ folderId: "ch1" }}>
        <BilibiliOnlineDialog courseId="c1" onClose={onClose} returnFocusRef={{ current: null }} {...props} />
      </ImportOptionsContext.Provider>
    </QueryClientProvider>,
  );
  return { onClose, unmount: view.unmount };
}

const linkBox = () => screen.getByRole("textbox", { name: "粘贴 B 站分享文案、视频链接或 BV 号" });
function importLink(text: string) {
  fireEvent.change(linkBox(), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "导入" }));
}

describe("BilibiliOnlineDialog", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    localStorage.clear();
    mockIpc.videos.list.mockReset().mockResolvedValue([]);
    mockIpc.onlineStudy.list.mockReset().mockResolvedValue([]);
    mockIpc.onlineStudy.resolveShort.mockReset();
    mockIpc.onlineStudy.createLecture.mockReset().mockResolvedValue({ status: "created", video: lecture });
    mockIpc.downloads.enqueue.mockReset().mockResolvedValue([]);
  });

  it("只有一个链接框和「导入」：导入好了就关掉", async () => {
    const onImported = vi.fn();
    const { onClose } = renderDialog({ onImported });
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["取消", "导入"]);
    expect(screen.getByRole("button", { name: "导入" })).toBeDisabled();

    importLink(`【组合体三视图】 ${URL_1}?p=2&spm_id_from=333.999&t=30`);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onImported).toHaveBeenCalledTimes(1);
    // 讲名留空：后端用 B 站上的标题，这一 P 有自己的名字。
    expect(mockIpc.onlineStudy.createLecture).toHaveBeenCalledWith("c1", { url: `${URL_1}?p=2`, title: "" }, undefined, "ch1");
  });

  it("回车就导入；b23.tv 短链先展开", async () => {
    mockIpc.onlineStudy.resolveShort.mockResolvedValue(`${URL_1}?p=2&t=45`);
    const { onClose } = renderDialog();
    fireEvent.change(linkBox(), { target: { value: "【导论】https://b23.tv/ABc123?token=private" } });
    fireEvent.submit(linkBox());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockIpc.onlineStudy.resolveShort).toHaveBeenCalledWith("ABc123");
    expect(mockIpc.onlineStudy.createLecture).toHaveBeenCalledWith("c1", { url: `${URL_1}?p=2`, title: "" }, undefined, "ch1");
  });

  it.each(["https://bilibili.com.invalid/video/BV1xx411c7mD", "https://b23.tv/gone"])("认不出的链接说一句：%s", async (text) => {
    mockIpc.onlineStudy.resolveShort.mockResolvedValue(null);
    const { onClose } = renderDialog();
    importLink(text);
    expect(await screen.findByText(/没认出是哪个 B 站视频/)).toBeInTheDocument();
    expect(mockIpc.onlineStudy.createLecture).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // 改了链接，上一次的说明就收起。
    fireEvent.change(linkBox(), { target: { value: URL_1 } });
    expect(screen.queryByText(/没认出是哪个 B 站视频/)).not.toBeInTheDocument();
  });

  it("B 站要登录：原地扫码，登录后接着导入", async () => {
    mockIpc.onlineStudy.createLecture.mockResolvedValueOnce({ status: "needLogin", video: null });
    const { onClose } = renderDialog();
    importLink(URL_1);
    expect(await screen.findByTestId("qr")).toBeInTheDocument();
    expect(screen.getByText(/登录后才给这个视频的字幕/)).toBeInTheDocument();
    login.done();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockIpc.onlineStudy.createLecture).toHaveBeenCalledTimes(2);
  });

  it("没有字幕时才摆出字幕文件和下载视频", async () => {
    mockIpc.onlineStudy.createLecture.mockResolvedValueOnce({ status: "noSubtitle", video: null });
    const onDownload = vi.fn();
    const { onClose } = renderDialog({ onDownload });
    expect(screen.queryByRole("button", { name: "用字幕文件…" })).not.toBeInTheDocument();
    importLink(URL_1);
    expect(await screen.findByText(/在 B 站上没有字幕/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "下载视频" }));
    expect(onDownload).toHaveBeenCalledWith(URL_1);

    expect(screen.getByRole("button", { name: "用字幕文件…" })).toBeInTheDocument();
    const file = new File(["1\n00:00:01,000 --> 00:00:02,000\n你好\n"], "课.srt");
    fireEvent.change(screen.getByLabelText("用字幕文件…", { selector: "input" }), { target: { files: [file] } });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockIpc.onlineStudy.createLecture).toHaveBeenLastCalledWith("c1", { url: URL_1, title: "" }, file, "ch1");
  });

  it("没连上 B 站：写原因、能重试，也能用自己的字幕文件", async () => {
    mockIpc.onlineStudy.createLecture.mockRejectedValueOnce("B 站没有回应");
    const { onClose } = renderDialog();
    importLink(URL_1);
    expect(await screen.findByRole("alert")).toHaveTextContent("B 站没有回应");
    expect(screen.getByRole("button", { name: "用字幕文件…" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("课里已经有这一讲：直接打开", async () => {
    mockIpc.onlineStudy.createLecture.mockResolvedValue({ status: "exists", video: lecture });
    const openAt = vi.spyOn(usePlayer.getState(), "requestOpenAt");
    const { onClose } = renderDialog();
    importLink(URL_1);
    fireEvent.click(await screen.findByRole("button", { name: "打开这一讲" }));
    expect(onClose).toHaveBeenCalled();
    expect(openAt).toHaveBeenCalledWith("v9", 0);
  });

  it("以前存的链接：没整理过的一起导入，之后不再问", async () => {
    mockIpc.videos.list.mockResolvedValue([lecture]);
    mockIpc.onlineStudy.list.mockResolvedValue([saved(1, "三视图"), saved(2, "剖视图"), saved(3, "BV1xx411c7mD")]);
    mockIpc.downloads.enqueue.mockResolvedValue([
      { id: "d1", batchId: "b", courseId: "c1", url: saved(2, "").url, status: "queued" },
      { id: "d2", batchId: "b", courseId: "c1", url: saved(3, "").url, status: "queued" },
    ]);
    const first = renderDialog();
    expect(await screen.findByText("以前存的 2 个链接还没导入")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "都导入" }));
    expect(await screen.findByText(/^2 个排上了/)).toBeInTheDocument();
    const [, requests] = mockIpc.downloads.enqueue.mock.calls[0];
    // 没起过名字的，标题就是 BV 号：不拿它当讲名。
    expect(requests).toEqual([
      { url: `${URL_1}?p=2`, title: "剖视图", subtitleOnly: true, folderId: "ch1" },
      { url: `${URL_1}?p=3`, title: undefined, subtitleOnly: true, folderId: "ch1" },
    ]);
    first.unmount();

    renderDialog();
    await waitFor(() => expect(mockIpc.onlineStudy.list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mockIpc.videos.list).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/以前存的/)).not.toBeInTheDocument();
  });

  it("以前存的链接点「不用」：不再问，链接不删", async () => {
    mockIpc.onlineStudy.list.mockResolvedValue([saved(2, "剖视图", 50)]);
    renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "不用" }));
    expect(screen.queryByText(/以前存的/)).not.toBeInTheDocument();
    expect(localStorage.getItem("bili.savedLinks.c1")).toBe("50");
    expect(mockIpc.downloads.enqueue).not.toHaveBeenCalled();
  });
});
