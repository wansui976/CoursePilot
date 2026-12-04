import "@testing-library/jest-dom/vitest";
import i18n from "@/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DeepLinkRow } from "./DeepLinkRow";

const { invokeMock, listeners } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listeners: new Map<string, () => void>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((name: string, handler: () => void) => {
    listeners.set(name, handler);
    return Promise.resolve(() => listeners.delete(name));
  }),
}));

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
  invokeMock.mockReset();
  listeners.clear();
});

describe("时间戳链接", () => {
  it("macOS 开发版：直接说明为什么 Obsidian 里点了没反应", async () => {
    invokeMock.mockResolvedValue("macos_dev_build");
    render(<DeepLinkRow />);
    expect(await screen.findByText("开发版里点不了")).toBeInTheDocument();
    expect(screen.getByText(/放进「应用程序」并打开一次/)).toBeInTheDocument();
  });

  it("「试一下」：链接绕系统一圈回来了就说能用", async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "cmd_deep_link_status") return "ready";
      if (command === "cmd_test_deep_link") {
        // 系统把 coursepilot://ping 交回来。
        queueMicrotask(() => listeners.get("deep-link-ping")?.());
      }
      return undefined;
    });
    render(<DeepLinkRow />);
    fireEvent.click(await screen.findByRole("button", { name: "试一下" }));
    expect(await screen.findByText(/能用：系统把链接交回了 CoursePilot/)).toBeInTheDocument();
  });

  it("Windows / Linux 没登记时可以重新登记", async () => {
    let registered = false;
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "cmd_deep_link_status") return registered ? "ready" : "not_registered";
      if (command === "cmd_register_deep_link") registered = true;
      return undefined;
    });
    render(<DeepLinkRow />);
    fireEvent.click(await screen.findByRole("button", { name: "重新登记" }));
    expect(await screen.findByText("点了能跳回视频")).toBeInTheDocument();
  });
});
