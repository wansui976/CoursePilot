import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/i18n";

const mocks = vi.hoisted(() => ({
  usage: vi.fn(),
  purgeAll: vi.fn(),
  cleanup: vi.fn(),
  invoke: vi.fn(),
  confirm: vi.fn(),
  android: vi.fn(),
}));
vi.mock("@/lib/ipc", () => ({
  ipc: { app: { storageUsage: mocks.usage, cleanupOrphanMedia: mocks.cleanup }, trash: { purgeAll: mocks.purgeAll } },
}));
vi.mock("@/lib/platform", () => ({ isAndroid: mocks.android, isMobile: () => true }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: mocks.confirm }));

import { MobileStorage } from "./MobileStorage";

const MB = 1024 * 1024;
const usage = {
  total_bytes: 1000 * MB,
  video_bytes: 600 * MB,
  derived_bytes: 200 * MB,
  trash_video_bytes: 90 * MB,
  trash_derived_bytes: 10 * MB,
  trashed_count: 2,
  other_bytes: 100 * MB,
};

describe("MobileStorage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.usage.mockResolvedValue(usage);
    mocks.android.mockReturnValue(false);
    mocks.confirm.mockResolvedValue(true);
  });

  it("没读成时写原因、给重试，不写 0", async () => {
    mocks.usage.mockRejectedValueOnce(new Error("数目对不上"));
    render(<MobileStorage />);
    expect(await screen.findByText(/数目对不上/)).toBeInTheDocument();
    expect(screen.queryByText("0 B")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("1000 MB")).toBeInTheDocument();
  });

  it("安卓上写设备还剩多少；临时文件不到一天的不给清", async () => {
    mocks.android.mockReturnValue(true);
    mocks.invoke.mockResolvedValue({ "shared-files": MB, feynman: 0, eligible: 0, free: 2048 * MB, freed: 0 });
    render(<MobileStorage />);
    expect(await screen.findByText("设备还剩 2.0 GB")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "清理：临时文件" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "清理：网页图片与资源" })).toBeEnabled();
  });

  it("清空回收站失败时原因写在用量那一组，回收站空了就没有按钮", async () => {
    mocks.purgeAll.mockRejectedValueOnce(new Error("被占用"));
    render(<MobileStorage />);
    fireEvent.click(await screen.findByRole("button", { name: "清空回收站" }));
    expect(await screen.findByText(/清空回收站失败.*被占用/)).toBeInTheDocument();

    mocks.purgeAll.mockResolvedValueOnce(2);
    mocks.usage.mockResolvedValue({ ...usage, trash_video_bytes: 0, trash_derived_bytes: 0, trashed_count: 0 });
    fireEvent.click(screen.getByRole("button", { name: "清空回收站" }));
    expect(await screen.findByText(/已清空回收站/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("button", { name: "清空回收站" })).not.toBeInTheDocument());
  });
});
