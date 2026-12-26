import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { Video } from "@/lib/types";
import { VideoWorkbench } from "./VideoWorkbench";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    videos: { mediaUrl: vi.fn(), filePresent: vi.fn() },
    webdavImport: { streamUrl: vi.fn() },
    lanShare: { streamUrl: vi.fn() },
    slides: { list: vi.fn(), ensureImages: vi.fn() },
  },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("@/features/player", () => ({
  VideoPlayer: ({ src, remote }: { src: string; remote?: { kind: string } }) => (
    <div data-testid="player" data-src={src} data-remote={remote?.kind ?? "local"} />
  ),
}));
vi.mock("./WorkspaceLayout", () => ({
  WorkspaceLayout: ({ player }: { player: ReactNode }) => <div>{player}</div>,
}));
vi.mock("./TabsPanel", () => ({ TabsPanel: () => null }));
vi.mock("./ClipQueueBar", () => ({ ClipQueueBar: () => null }));
vi.mock("./DriveDownloadBar", () => ({ DriveDownloadBar: () => null }));
vi.mock("./LanDownloadBar", () => ({ LanDownloadBar: () => null }));
vi.mock("./DocumentStage", () => ({ DocumentStage: () => null }));
vi.mock("./RemoteMediaStage", () => ({ RemoteMediaStage: () => <div data-testid="remote-stage" /> }));

const video = {
  id: "v1",
  course_id: "c1",
  title: "01 概括",
  file_path: "/Volumes/U盘/课程/01.mp4",
  source_type: "local",
  source_uri: null,
} as unknown as Video;

function renderWorkbench(shown: Video = video) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <VideoWorkbench
        video={shown}
        course={undefined}
        courseVideos={[shown]}
        isPhoneDevice
        shellWide={false}
        availableWidth={400}
        backToConceptName={null}
        onReturnToKnowledge={() => {}}
        onReturnFromVideo={() => {}}
        onFullscreenChange={() => {}}
      />
    </QueryClientProvider>,
  );
}

describe("VideoWorkbench", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    mockIpc.videos.mediaUrl.mockReset().mockResolvedValue("http://127.0.0.1:9000/v1");
    mockIpc.videos.filePresent.mockReset().mockResolvedValue(true);
    mockIpc.webdavImport.streamUrl.mockReset().mockResolvedValue(null);
    mockIpc.lanShare.streamUrl.mockReset().mockResolvedValue(null);
    mockIpc.slides.list.mockReset().mockResolvedValue([]);
    mockIpc.slides.ensureImages.mockReset();
  });

  it("同步来的课件缺图：一打开这一讲就去取，教材不取", async () => {
    mockIpc.slides.list.mockResolvedValue([{ id: 1, image_path: "" }]);
    mockIpc.slides.ensureImages.mockResolvedValue({ total: 1, missing: 1, cloud: "notUploaded", captureError: null });
    const view = renderWorkbench();
    await waitFor(() => expect(mockIpc.slides.ensureImages).toHaveBeenCalledExactlyOnceWith("v1"));
    view.unmount();

    mockIpc.slides.list.mockClear();
    renderWorkbench({ ...video, source_uri: "document:pdf:1-9:书.pdf" });
    expect(mockIpc.slides.list).not.toHaveBeenCalled();
  });

  it("本机文件在：直接播本机，不去局域网找", async () => {
    renderWorkbench();
    const player = await screen.findByTestId("player");
    expect(player).toHaveAttribute("data-remote", "local");
    expect(player).toHaveAttribute("data-src", "http://127.0.0.1:9000/v1");
    expect(mockIpc.lanShare.streamUrl).not.toHaveBeenCalled();
  });

  it("本机文件不见了、局域网里有：改播局域网那一份", async () => {
    mockIpc.videos.filePresent.mockResolvedValue(false);
    mockIpc.lanShare.streamUrl.mockResolvedValue("http://192.168.1.5:7000/v1");
    renderWorkbench();
    await waitFor(() =>
      expect(screen.getByTestId("player")).toHaveAttribute("data-src", "http://192.168.1.5:7000/v1"),
    );
    expect(screen.getByTestId("player")).toHaveAttribute("data-remote", "lan");
  });

  it("本机文件不见了、哪里都找不到：仍交给本机播放器说明文件不见了", async () => {
    mockIpc.videos.filePresent.mockResolvedValue(false);
    renderWorkbench();
    await waitFor(() => expect(mockIpc.lanShare.streamUrl).toHaveBeenCalledWith("v1"));
    const player = await screen.findByTestId("player");
    expect(player).toHaveAttribute("data-remote", "local");
    expect(screen.queryByTestId("remote-stage")).not.toBeInTheDocument();
  });
});
