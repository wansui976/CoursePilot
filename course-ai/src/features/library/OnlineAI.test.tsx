import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { OnlineAI } from "./OnlineAI";

const { invoke, get, set } = vi.hoisted(() => ({ invoke: vi.fn(), get: vi.fn(), set: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@/lib/ipc", () => ({ ipc: { settings: { get, set } } }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

function mount() {
  render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}>
    <OnlineAI videoId="v1" />
  </QueryClientProvider>);
}

it("requires opting in and explicitly submitting before contacting the model", async () => {
  get.mockResolvedValue(null);
  set.mockResolvedValue(undefined);
  invoke.mockResolvedValue("摘要");
  mount();
  const toggle = screen.getByRole("switch") as HTMLButtonElement;
  await waitFor(() => expect(toggle.disabled).toBe(false));
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(toggle);
  fireEvent.change(await screen.findByRole("textbox"), {target:{value:"课程字幕"}});
  expect(set).toHaveBeenCalledWith("bili_online_ai_opt_in", "1");
  expect(invoke).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", {name:/发送并生成/}));
  await screen.findByText("摘要");
  expect(invoke).toHaveBeenCalledWith("cmd_online_study_generate", { kind: "discussion", text: "课程字幕" });
  fireEvent.click(toggle);
  await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
  expect(set).toHaveBeenLastCalledWith("bili_online_ai_opt_in", "0");
});

it("stays disabled when the preference cannot be read", async () => {
  get.mockRejectedValue(new Error("offline"));
  mount();
  await screen.findByRole("alert");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
});

it("reads a GB18030 subtitle file without mojibake", async () => {
  get.mockResolvedValue("1");
  mount();
  const input = await screen.findByLabelText("读取字幕");
  // GB18030 的「答案」：file.text() 只按 UTF-8 读，会变成替换符。
  const file = new File([new Uint8Array([0xb4, 0xf0, 0xb0, 0xb8])], "lecture.srt");
  fireEvent.change(input, { target: { files: [file] } });
  await waitFor(() => expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("答案"));
});
