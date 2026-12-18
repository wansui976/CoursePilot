import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BilibiliQrLogin } from "./BilibiliQrLogin";

const { mockTools, clearImportProbeCache } = vi.hoisted(() => ({
  mockTools: {
    bilibiliQrStart: vi.fn(),
    bilibiliQrPoll: vi.fn(),
  },
  clearImportProbeCache: vi.fn(),
}));

vi.mock("@/lib/ipc", () => ({ ipc: { tools: mockTools } }));
vi.mock("@/lib/importProbeCache", () => ({ clearImportProbeCache }));

function ticket(key: string) {
  return {
    qrcodeKey: key,
    svg: `<svg xmlns='http://www.w3.org/2000/svg' data-key='${key}'></svg>`,
    expiresInSecs: 180,
  };
}

describe("BilibiliQrLogin", () => {
  beforeEach(() => {
    mockTools.bilibiliQrStart.mockReset();
    mockTools.bilibiliQrPoll.mockReset();
    clearImportProbeCache.mockReset();
  });

  it("shows the QR code and walks through scanned → logged in", async () => {
    mockTools.bilibiliQrStart.mockResolvedValue(ticket("k1"));
    mockTools.bilibiliQrPoll
      .mockResolvedValueOnce("waiting")
      .mockResolvedValueOnce("scanned")
      .mockResolvedValue("loggedIn");
    const onLoggedIn = vi.fn();
    render(<BilibiliQrLogin onLoggedIn={onLoggedIn} pollIntervalMs={5} />);

    const img = await screen.findByAltText("B 站登录二维码");
    expect(img.getAttribute("src")).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
    await waitFor(() => expect(onLoggedIn).toHaveBeenCalledTimes(1));
    expect(mockTools.bilibiliQrPoll).toHaveBeenCalledWith("k1");
    expect(mockTools.bilibiliQrPoll).toHaveBeenCalledTimes(3);
    expect(clearImportProbeCache).toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent("登录成功");
  });

  it("tells the user to confirm on the phone after scanning", async () => {
    mockTools.bilibiliQrStart.mockResolvedValue(ticket("k1"));
    mockTools.bilibiliQrPoll.mockResolvedValue("scanned");
    render(<BilibiliQrLogin onLoggedIn={vi.fn()} pollIntervalMs={5} />);

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("已扫码，请在手机上确认登录"),
    );
  });

  it("offers a fresh QR code after the old one expires", async () => {
    mockTools.bilibiliQrStart
      .mockResolvedValueOnce(ticket("old"))
      .mockResolvedValueOnce(ticket("new"));
    mockTools.bilibiliQrPoll.mockImplementation(async (key: string) =>
      key === "old" ? "expired" : "waiting",
    );
    render(<BilibiliQrLogin onLoggedIn={vi.fn()} pollIntervalMs={5} />);

    fireEvent.click(await screen.findByRole("button", { name: "刷新二维码" }));

    await waitFor(() => expect(mockTools.bilibiliQrPoll).toHaveBeenCalledWith("new"));
    expect(mockTools.bilibiliQrStart).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "刷新二维码" })).not.toBeInTheDocument();
  });

  it("stops polling and offers a retry after repeated failures", async () => {
    mockTools.bilibiliQrStart.mockResolvedValue(ticket("k1"));
    mockTools.bilibiliQrPoll.mockRejectedValue(new Error("连不上 B 站登录服务"));
    render(<BilibiliQrLogin onLoggedIn={vi.fn()} pollIntervalMs={5} />);

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /重试/ })).toBeInTheDocument();
    expect(mockTools.bilibiliQrPoll).toHaveBeenCalledTimes(3);
  });

  it("shows an error when the QR code can't be generated", async () => {
    mockTools.bilibiliQrStart.mockRejectedValue(new Error("B 站没给出登录二维码"));
    render(<BilibiliQrLogin onLoggedIn={vi.fn()} pollIntervalMs={5} />);

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByAltText("B 站登录二维码")).not.toBeInTheDocument();
    expect(mockTools.bilibiliQrPoll).not.toHaveBeenCalled();
  });
});
