import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { RemoteSyncE2eeStatus } from "@/lib/ipc";
import { RemoteSyncE2eeGroup } from "./RemoteSyncE2eeGroup";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    remoteSync: {
      e2eeStatus: vi.fn(),
      e2eeEnable: vi.fn(),
      e2eeUnlock: vi.fn(),
      e2eeChange: vi.fn(),
    },
  },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));

const off: RemoteSyncE2eeStatus = { remote: "off", unlocked: false, mismatch: false, sealed: false, error: null };
const on: RemoteSyncE2eeStatus = { remote: "on", unlocked: true, mismatch: false, sealed: true, error: null };

function type(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe("RemoteSyncE2eeGroup", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    for (const fn of Object.values(mockIpc.remoteSync)) fn.mockReset().mockResolvedValue(undefined);
  });

  it("没开时设同步密码：太短、两次不一样都不让提交，开了以后重读状态", async () => {
    mockIpc.remoteSync.e2eeStatus.mockResolvedValueOnce(off).mockResolvedValue(on);
    render(<RemoteSyncE2eeGroup round="r1" />);
    expect(await screen.findByText(/没开：网盘服务商能看到/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "设置同步密码…" }));
    expect(await screen.findByText(/开了以后不能关/)).toBeInTheDocument();
    const submit = screen.getByRole("button", { name: "开启加密" });

    type("同步密码", "short");
    expect(screen.getByRole("alert")).toHaveTextContent("至少 8 个字");
    expect(submit).toBeDisabled();
    type("同步密码", "correct horse");
    type("再输一次", "correct hors");
    expect(screen.getByRole("alert")).toHaveTextContent("两次输的不一样");
    expect(submit).toBeDisabled();
    type("再输一次", "correct horse");
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    await waitFor(() => expect(mockIpc.remoteSync.e2eeEnable).toHaveBeenCalledWith("correct horse"));
    expect(await screen.findByText("网盘上只有密文")).toBeInTheDocument();
    expect(screen.getByText("已开启")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "开启加密" })).not.toBeInTheDocument();
  });

  it("别的设备开了加密：这台设备要输入同步密码，输错原地报错", async () => {
    mockIpc.remoteSync.e2eeStatus.mockResolvedValue({ ...off, remote: "on" });
    mockIpc.remoteSync.e2eeUnlock.mockRejectedValueOnce("配置错误：同步密码不对");
    render(<RemoteSyncE2eeGroup round="r1" />);
    expect(await screen.findByText(/输入同步密码，这台设备才会继续同步/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "输入同步密码…" }));
    expect(screen.queryByLabelText("再输一次")).not.toBeInTheDocument();
    type("同步密码", "wrong one");
    fireEvent.click(screen.getByRole("button", { name: "解开" }));
    expect(await screen.findByText(/同步密码不对/)).toBeInTheDocument();

    mockIpc.remoteSync.e2eeStatus.mockResolvedValue(on);
    type("同步密码", "correct horse");
    fireEvent.click(screen.getByRole("button", { name: "解开" }));
    await waitFor(() => expect(mockIpc.remoteSync.e2eeUnlock).toHaveBeenLastCalledWith("correct horse"));
    expect(await screen.findByText("网盘上只有密文")).toBeInTheDocument();
  });

  it("改同步密码要先输现在的", async () => {
    mockIpc.remoteSync.e2eeStatus.mockResolvedValue({ ...on, sealed: false });
    render(<RemoteSyncE2eeGroup round="r1" />);
    expect(await screen.findByText(/把这台设备之前传上去的数据重写成密文/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "改同步密码…" }));
    const submit = await screen.findByRole("button", { name: "改密码" });
    type("新的同步密码", "battery staple");
    type("再输一次", "battery staple");
    expect(submit).toBeDisabled();
    type("现在的同步密码", "correct horse");
    fireEvent.click(submit);
    await waitFor(() => expect(mockIpc.remoteSync.e2eeChange).toHaveBeenCalledWith("correct horse", "battery staple"));
  });

  it("连不上网盘时写原因，可以重新检查；同步完一轮重读", async () => {
    mockIpc.remoteSync.e2eeStatus.mockResolvedValue({ ...off, remote: "unknown", error: "网络连不上" });
    const { rerender } = render(<RemoteSyncE2eeGroup round="r1" />);
    expect(await screen.findByText(/连不上网盘，看不到加密设置：网络连不上/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
    await waitFor(() => expect(mockIpc.remoteSync.e2eeStatus).toHaveBeenCalledTimes(2));
    rerender(<RemoteSyncE2eeGroup round="r2" />);
    await waitFor(() => expect(mockIpc.remoteSync.e2eeStatus).toHaveBeenCalledTimes(3));
  });
});
