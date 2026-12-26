import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BiliAccount } from "./BiliAccount";

const mocks = vi.hoisted(() => ({ has: vi.fn(), state: vi.fn(), invoke: vi.fn() }));
vi.mock("@/lib/ipc", () => ({ ipc: { tools: { hasBilibiliCookies: mocks.has, bilibiliLoginState: mocks.state } } }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("./BilibiliLoginDialog", () => ({ BilibiliLoginDialog: () => <p>扫码</p> }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const open = () =>
  render(<QueryClientProvider client={new QueryClient()}><BiliAccount /></QueryClientProvider>);

it("offers only login when nothing is saved", async () => {
  mocks.has.mockResolvedValue(false);
  open();
  expect(await screen.findByText("没登录")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "退出" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "登录" }));
  expect(screen.getByText("扫码")).toBeInTheDocument();
});

it("checks and logs out of a saved account, and offers login again once it expired", async () => {
  mocks.has.mockResolvedValue(true);
  mocks.state.mockResolvedValue(false);
  open();
  fireEvent.click(await screen.findByRole("button", { name: "检查" }));
  expect(await screen.findByText("登录已失效")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "登录" })).toBeInTheDocument();

  mocks.has.mockResolvedValue(false);
  fireEvent.click(screen.getByRole("button", { name: "退出" }));
  expect(await screen.findByText("已退出课程账号")).toBeInTheDocument();
  expect(mocks.invoke).toHaveBeenCalledWith("cmd_bili_logout");
});
