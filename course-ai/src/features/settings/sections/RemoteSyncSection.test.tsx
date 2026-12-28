import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render as renderPlain, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { RemoteSyncStatus } from "@/lib/ipc";
import { qk } from "@/lib/queryKeys";
import { RemoteSyncSection } from "./RemoteSyncSection";

const { mockIpc, mockConfirm } = vi.hoisted(() => ({
  mockConfirm: vi.fn(),
  mockIpc: {
    remoteSync: {
      status: vi.fn(),
      test: vi.fn(),
      drives: vi.fn(),
      save: vi.fn(),
      setEnabled: vi.fn(),
      now: vi.fn(),
      nudge: vi.fn(),
      retireDevice: vi.fn(),
      e2eeStatus: vi.fn(),
      setUploadSlides: vi.fn(),
      setLlm: vi.fn(),
    },
    lanShare: {
      status: vi.fn(() =>
        Promise.resolve({ supported: true, enabled: false, running: false, port: null, addresses: [], error: null }),
      ),
      setEnabled: vi.fn(),
    },
  },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: mockConfirm }));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(() => Promise.resolve(() => {})) }));

function status(overrides: Partial<RemoteSyncStatus> = {}): RemoteSyncStatus {
  return {
    enabled: false,
    url: "",
    folder: "CoursePilot",
    user: "",
    hasPassword: false,
    deviceId: "d1",
    deviceName: "Windows",
    pending: 0,
    devices: [],
    state: { running: false, lastSuccessAt: null, lastError: null, lastReport: null },
    uploadMedia: false,
    uploadSlides: false,
    syncLlm: false,
    encrypted: false,
    media: { uploading: null, lastError: null },
    ...overrides,
  };
}

function render(ui: ReactElement, client = new QueryClient()) {
  return renderPlain(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe("RemoteSyncSection", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    for (const fn of Object.values(mockIpc.remoteSync)) fn.mockReset().mockResolvedValue(undefined);
  });

  it("同步大模型配置要先开端到端加密，有了密钥才开得了", async () => {
    const configured = { enabled: true, url: "https://dav.jianguoyun.com/dav/", user: "me", hasPassword: true };
    mockIpc.remoteSync.status.mockResolvedValue(status(configured));
    const { unmount } = render(<RemoteSyncSection />);
    expect(await screen.findByRole("switch", { name: "同步大模型配置" })).toBeDisabled();
    expect(screen.getByText("会带上 API Key，先在上面开启端到端加密")).toBeInTheDocument();
    unmount();

    mockIpc.remoteSync.status.mockResolvedValue(status({ ...configured, encrypted: true }));
    render(<RemoteSyncSection />);
    fireEvent.click(await screen.findByRole("switch", { name: "同步大模型配置" }));
    await waitFor(() => expect(mockIpc.remoteSync.setLlm).toHaveBeenCalledWith(true));
  });

  it("在这里开了同步，主界面的「同步」按钮读的那份状态马上跟着变", async () => {
    const configured = { url: "https://dav.jianguoyun.com/dav/", user: "me", hasPassword: true };
    mockIpc.remoteSync.status.mockResolvedValueOnce(status(configured));
    mockIpc.remoteSync.status.mockResolvedValue(status({ ...configured, enabled: true }));
    const client = new QueryClient();
    render(<RemoteSyncSection />, client);
    fireEvent.click(await screen.findByRole("switch", { name: "开启同步" }));
    await waitFor(() => expect(client.getQueryData(qk.remoteSync())).toMatchObject({ enabled: true }));
  });

  it("没配好之前不能开同步；填齐后保存并测试，密码不回显", async () => {
    mockIpc.remoteSync.status.mockResolvedValue(status());
    mockIpc.remoteSync.test.mockResolvedValue({ devices: 1, drives: [] });
    render(<RemoteSyncSection />);

    // 坚果云的地址默认填好。
    expect(await screen.findByDisplayValue("https://dav.jianguoyun.com/dav/")).toBeInTheDocument();
    expect(screen.getByText("先填好网盘并保存")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: "开启同步" }));
    expect(mockIpc.remoteSync.setEnabled).not.toHaveBeenCalled();

    const save = screen.getByRole("button", { name: "保存" });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText("账号"), { target: { value: " me@example.com " } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "app-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
    expect(await screen.findByText("已连上 · 网盘上已有 1 台设备")).toBeInTheDocument();
    const draft = { url: "https://dav.jianguoyun.com/dav/", folder: "CoursePilot", user: "me@example.com", password: "app-pass" };
    expect(mockIpc.remoteSync.test).toHaveBeenCalledWith(draft);

    fireEvent.click(save);
    await waitFor(() => expect(mockIpc.remoteSync.save).toHaveBeenCalledWith(draft));
    await waitFor(() => expect(screen.getByLabelText("密码")).toHaveValue(""));
  });

  /** 选好 OpenList，填地址和账号。 */
  async function fillOpenList(url = "192.168.1.5:5244") {
    fireEvent.change(await screen.findByLabelText("服务"), { target: { value: "openlist" } });
    fireEvent.change(screen.getByLabelText("WebDAV 地址"), { target: { value: url } });
    fireEvent.change(screen.getByLabelText("账号"), { target: { value: "admin" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "pw" } });
  }

  it("OpenList 挂着几个网盘：列出来选一个，文件夹跟着放进去，再存", async () => {
    mockIpc.remoteSync.status.mockResolvedValue(status());
    mockIpc.remoteSync.drives.mockResolvedValue(["百度网盘", "阿里云盘"]);
    mockIpc.remoteSync.test.mockResolvedValue({ devices: 0, drives: [] });
    render(<RemoteSyncSection />);
    await fillOpenList();

    fireEvent.click(screen.getByRole("button", { name: "列出网盘" }));
    const baidu = await screen.findByRole("radio", { name: "百度网盘" });
    // 地址漏的 http:// 和 /dav/ 补上了。
    const server = { url: "http://192.168.1.5:5244/dav/", user: "admin", password: "pw" };
    expect(mockIpc.remoteSync.drives).toHaveBeenCalledWith(server);
    expect(baidu).not.toBeChecked();
    expect(screen.getByText("还没选，选好再保存")).toBeInTheDocument();

    fireEvent.click(baidu);
    expect(screen.getByLabelText("网盘里的文件夹")).toHaveValue("百度网盘/CoursePilot");
    fireEvent.click(screen.getByRole("radio", { name: "阿里云盘" }));
    expect(screen.getByLabelText("网盘里的文件夹")).toHaveValue("阿里云盘/CoursePilot");

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(mockIpc.remoteSync.save).toHaveBeenCalledWith({ ...server, folder: "阿里云盘/CoursePilot" }),
    );
  });

  it("没选网盘就点保存：不存，把能选的摆出来", async () => {
    mockIpc.remoteSync.status.mockResolvedValue(status());
    mockIpc.remoteSync.test.mockResolvedValue({ devices: 0, drives: ["百度网盘", "阿里云盘"] });
    render(<RemoteSyncSection />);
    await fillOpenList();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("radio", { name: "百度网盘" })).toBeInTheDocument();
    expect(mockIpc.remoteSync.save).not.toHaveBeenCalled();
    expect(screen.queryByText("已保存")).not.toBeInTheDocument();
  });

  it("OpenList 没开着也能先存下来", async () => {
    mockIpc.remoteSync.status.mockResolvedValue(status());
    mockIpc.remoteSync.test.mockRejectedValue("连不上同步服务器");
    render(<RemoteSyncSection />);
    await fillOpenList();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mockIpc.remoteSync.save).toHaveBeenCalled());
  });

  it("只挂了一个网盘：测试时直接放进去再试", async () => {
    mockIpc.remoteSync.status.mockResolvedValue(status());
    mockIpc.remoteSync.test.mockImplementation(async ({ folder }: { folder: string }) =>
      folder === "百度网盘/CoursePilot" ? { devices: 2, drives: [] } : { devices: 0, drives: ["百度网盘"] },
    );
    render(<RemoteSyncSection />);
    await fillOpenList();
    fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
    expect(await screen.findByText("已连上 · 网盘上已有 2 台设备")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "百度网盘" })).toBeChecked();
    expect(screen.getByLabelText("网盘里的文件夹")).toHaveValue("百度网盘/CoursePilot");
  });

  it("原来的网盘暂时没挂上、只剩另一个：不自动换过去", async () => {
    mockIpc.remoteSync.status.mockResolvedValue(
      status({ url: "http://127.0.0.1:5244/dav/", folder: "百度网盘/CoursePilot", user: "admin", hasPassword: true }),
    );
    mockIpc.remoteSync.test.mockResolvedValue({ devices: 0, drives: ["阿里云盘"] });
    render(<RemoteSyncSection />);
    fireEvent.click(await screen.findByRole("button", { name: "测试连接" }));
    expect(await screen.findByRole("radio", { name: "阿里云盘" })).not.toBeChecked();
    expect(screen.getByLabelText("网盘里的文件夹")).toHaveValue("百度网盘/CoursePilot");
    expect(mockIpc.remoteSync.test).toHaveBeenCalledTimes(1);
  });

  it("改了地址，列出来的网盘就作废", async () => {
    mockIpc.remoteSync.status.mockResolvedValue(status());
    mockIpc.remoteSync.drives.mockResolvedValue(["百度网盘"]);
    render(<RemoteSyncSection />);
    await fillOpenList();
    fireEvent.click(screen.getByRole("button", { name: "列出网盘" }));
    await screen.findByRole("radio", { name: "百度网盘" });
    fireEvent.change(screen.getByLabelText("WebDAV 地址"), { target: { value: "http://10.0.0.2:5244/dav/" } });
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
  });

  it("群晖这类最上层不让建文件夹的：测试后也能选", async () => {
    mockIpc.remoteSync.status.mockResolvedValue(
      status({ url: "https://nas.local:5006/", folder: "CoursePilot", user: "me", hasPassword: true }),
    );
    mockIpc.remoteSync.test.mockResolvedValue({ devices: 0, drives: ["homes", "video"] });
    render(<RemoteSyncSection />);
    fireEvent.click(await screen.findByRole("button", { name: "测试连接" }));
    expect(await screen.findByRole("radiogroup", { name: "放在哪个文件夹里" })).toBeInTheDocument();
    expect(screen.queryByText(/已连上/)).not.toBeInTheDocument();
  });

  it("开着时显示上次同步、待上传条数和其它设备，可以立即同步", async () => {
    const now = Date.now();
    mockIpc.remoteSync.status.mockResolvedValue(
      status({
        enabled: true,
        url: "https://dav.jianguoyun.com/dav/",
        user: "me",
        hasPassword: true,
        pending: 3,
        devices: [{ deviceId: "d2", name: "安卓", platform: "android", seenAt: now - 60_000 }],
        state: { running: false, lastSuccessAt: now - 120_000, lastError: null, lastReport: null },
      }),
    );
    mockIpc.remoteSync.now.mockResolvedValue({ pushed: 3, pulled: 0, applied: 0, parked: 0, pending: 0 });
    render(<RemoteSyncSection />);

    expect(await screen.findByText("还有 3 条改动等着上传")).toBeInTheDocument();
    expect(screen.getByText("安卓")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "立即同步" }));
    await waitFor(() => expect(mockIpc.remoteSync.now).toHaveBeenCalled());
  });

  it("课件图和视频各有开关，进度写在正在传的那一行", async () => {
    const on = {
      enabled: true,
      url: "https://dav.jianguoyun.com/dav/",
      user: "me",
      hasPassword: true,
      uploadMedia: true,
    };
    mockIpc.remoteSync.status.mockResolvedValue(status(on));
    const view = render(<RemoteSyncSection />);
    const slides = await screen.findByRole("switch", { name: "上传课件图" });
    expect(slides).not.toBeChecked();
    fireEvent.click(slides);
    await waitFor(() => expect(mockIpc.remoteSync.setUploadSlides).toHaveBeenCalledWith(true));
    view.unmount();

    mockIpc.remoteSync.status.mockResolvedValue(
      status({
        ...on,
        uploadSlides: true,
        media: {
          uploading: { kind: "slides", videoId: "v1", title: "01 栈.mp4", sent: 3, total: 12 },
          lastError: null,
        },
      }),
    );
    render(<RemoteSyncSection />);
    expect(await screen.findAllByRole("progressbar")).toHaveLength(1);
    expect(screen.getByRole("progressbar", { name: "正在上传：01 栈（25%）" })).toBeInTheDocument();
    // 视频那一行没在传，照旧写它自己的那句。
    expect(screen.getByText("网盘上已有的不会重传；断了会从缺的那一块接着传")).toBeInTheDocument();
  });

  it("移除另一台设备前先确认，取消就什么都不做", async () => {
    mockIpc.remoteSync.status.mockResolvedValue(
      status({
        enabled: true,
        url: "https://dav.jianguoyun.com/dav/",
        user: "me",
        hasPassword: true,
        devices: [{ deviceId: "old-phone", name: "旧手机", platform: "android", seenAt: Date.now() - 90 * 86_400_000 }],
      }),
    );
    mockIpc.remoteSync.retireDevice.mockResolvedValue(undefined);
    render(<RemoteSyncSection />);
    const button = await screen.findByRole("button", { name: "移除设备「旧手机」" });

    mockConfirm.mockResolvedValueOnce(false);
    fireEvent.click(button);
    await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1));
    expect(mockIpc.remoteSync.retireDevice).not.toHaveBeenCalled();

    mockConfirm.mockResolvedValueOnce(true);
    fireEvent.click(button);
    await waitFor(() => expect(mockIpc.remoteSync.retireDevice).toHaveBeenCalledWith("old-phone"));
    expect(String(mockConfirm.mock.calls[1][0])).toContain("不会丢");
  });
});
