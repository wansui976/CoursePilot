import "@/i18n";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QoderAccount } from "./QoderAccount";
import { TraeAccount } from "./TraeAccount";

const { mockIpc } = vi.hoisted(() => ({
  mockIpc: {
    qoder: { overview: vi.fn(), login: vi.fn(), logout: vi.fn() },
    trae: { overview: vi.fn(), importLocal: vi.fn(), importJson: vi.fn(), logout: vi.fn() },
  },
}));
vi.mock("@/lib/ipc", () => ({ ipc: mockIpc }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));

const ACK = "我了解上面的风险，自己承担";

describe("QoderAccount", () => {
  beforeEach(() => {
    for (const fn of Object.values(mockIpc.qoder)) fn.mockReset();
  });
  afterEach(cleanup);

  it("signs in with a PAT only after acknowledging the risk, then hides the risk note", async () => {
    mockIpc.qoder.overview.mockResolvedValue(null);
    mockIpc.qoder.login.mockResolvedValue({ name: "小明", uidHint: "1447df8a", region: "cn", userType: "pro" });
    render(<QoderAccount baseUrl="https://qoder.com.cn" onBaseUrlChange={() => {}} />);

    expect(await screen.findByRole("note")).toHaveTextContent("可能违反 Qoder 的服务条款");
    fireEvent.change(screen.getByLabelText("PAT"), { target: { value: " pt-abc " } });
    const login = screen.getByRole("button", { name: "登录" });
    expect(login).toBeDisabled();
    fireEvent.click(screen.getByLabelText(ACK));
    fireEvent.click(login);

    expect(await screen.findByText("小明")).toBeInTheDocument();
    expect(mockIpc.qoder.login).toHaveBeenCalledWith("pt-abc", "cn");
    expect(screen.getByText("国内站（qoder.com.cn） · pro")).toBeInTheDocument();
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });

  it("keeps the profile's address in step with the region", async () => {
    mockIpc.qoder.overview.mockResolvedValue(null);
    const onBaseUrlChange = vi.fn();
    render(<QoderAccount baseUrl="https://qoder.com.cn" onBaseUrlChange={onBaseUrlChange} />);
    fireEvent.change(await screen.findByLabelText("地区"), { target: { value: "global" } });
    expect(onBaseUrlChange).toHaveBeenCalledWith("https://qoder.com");
  });

  it("warns when the signed-in account is on the other site", async () => {
    mockIpc.qoder.overview.mockResolvedValue({ name: null, uidHint: "", region: "global", userType: "" });
    render(<QoderAccount baseUrl="https://qoder.com.cn" onBaseUrlChange={() => {}} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("和登录的账号不是同一个站");
  });
});

describe("TraeAccount", () => {
  beforeEach(() => {
    for (const fn of Object.values(mockIpc.trae)) fn.mockReset();
  });
  afterEach(cleanup);

  it("detects the local client's sign-in after acknowledging the risk", async () => {
    mockIpc.trae.overview.mockResolvedValue(null);
    mockIpc.trae.importLocal.mockResolvedValueOnce(null).mockResolvedValue({
      name: "小红",
      uidHint: "abcd1234",
      variant: "solo-intl",
      expiresAt: 0,
      canRefresh: false,
      desktop: true,
    });
    render(<TraeAccount />);

    expect(await screen.findByRole("note")).toHaveTextContent("可能违反 Trae 的服务条款");
    const detect = screen.getByRole("button", { name: "检测" });
    expect(detect).toBeDisabled();
    expect(screen.getByRole("button", { name: "导入" })).toBeDisabled();
    fireEvent.click(screen.getByLabelText(ACK));

    fireEvent.click(detect);
    expect(await screen.findByText("没找到，先在客户端登录一次")).toBeInTheDocument();
    fireEvent.click(detect);
    expect(await screen.findByText("小红")).toBeInTheDocument();
    // 不知道到期时间就只写版本，不拼出「到期时间未知 到期」。
    expect(screen.getByText("Trae SOLO 国际版")).toBeInTheDocument();
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });

  it("imports a pasted credential", async () => {
    mockIpc.trae.overview.mockResolvedValue(null);
    mockIpc.trae.importJson.mockResolvedValue({
      name: null,
      uidHint: "",
      variant: "cn",
      expiresAt: 1_800_000_000,
      canRefresh: true,
      desktop: false,
    });
    render(<TraeAccount />);
    fireEvent.click(await screen.findByLabelText(ACK));
    fireEvent.change(screen.getByLabelText("凭据"), { target: { value: ' {"accessToken":"x"} ' } });
    fireEvent.click(screen.getByRole("button", { name: "导入" }));
    expect(await screen.findByText("Trae 账号")).toBeInTheDocument();
    expect(mockIpc.trae.importJson).toHaveBeenCalledWith('{"accessToken":"x"}');
    expect(screen.getByText(/^Trae CN · .* 到期$/)).toBeInTheDocument();
  });
});
