import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { fireEvent, render as renderBare, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MoreStudyPanel } from "./MoreStudyPanel";

const lecture = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ipc", () => ({ ipc: { code: { lecture } } }));
vi.mock("./CodePanel", () => ({
  CodePanel: () => <div>代码内容</div>,
}));

const render = (ui: ReactElement) =>
  renderBare(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

beforeEach(() => lecture.mockResolvedValue({ snippets: [], spots: 0, scanned: false }));

vi.mock("./QuizPanel", () => ({
  QuizPanel: () => <div>练习内容</div>,
}));
vi.mock("./SlidesPanel", () => ({
  SlidesPanel: () => <div>课件内容</div>,
}));
vi.mock("./MindmapPanel", () => ({
  MindmapPanel: () => <div>脑图内容</div>,
}));
vi.mock("./ClipsPanel", () => ({
  ClipsPanel: () => <div>片段内容</div>,
}));
vi.mock("./RagSearchPanel", () => ({
  RagSearchPanel: ({ mode }: { mode: string }) => <div>搜索内容 {mode}</div>,
}));

vi.mock("./CommentsPanel", () => ({
  CommentsPanel: () => {
    throw new Error("评论炸了");
  },
}));

describe("MoreStudyPanel", () => {
  it("a crash in one section keeps the selector, so the others stay reachable", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<MoreStudyPanel videoId="video-1" initialView="comments" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("这块界面出错了");

    fireEvent.click(screen.getByRole("button", { name: "课件" }));
    expect(await screen.findByText("课件内容")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    quiet.mockRestore();
  });

  it("groups low-frequency study tools behind one compact selector", async () => {
    render(<MoreStudyPanel videoId="video-1" />);

    const group = screen.getByRole("group", { name: "更多学习资料" });
    expect(group).toBeInTheDocument();
    // 练习从一级 tab 并入更多后是这里的默认视图。
    expect(screen.getByRole("button", { name: "练习" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(await screen.findByText("练习内容")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "课件" }));
    expect(await screen.findByText("课件内容")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "脑图" }));
    expect(await screen.findByText("脑图内容")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "片段" }));
    expect(await screen.findByText("片段内容")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    expect(await screen.findByText("搜索内容 search")).toBeInTheDocument();
  });

  it("the code view only shows up for lectures with code in the slides", async () => {
    const { unmount } = render(<MoreStudyPanel videoId="video-1" />);
    await screen.findByText("练习内容");
    expect(screen.queryByRole("button", { name: "代码" })).not.toBeInTheDocument();
    unmount();

    lecture.mockResolvedValue({ snippets: [], spots: 3, scanned: false });
    render(<MoreStudyPanel videoId="video-2" />);
    fireEvent.click(await screen.findByRole("button", { name: "代码" }));
    expect(await screen.findByText("代码内容")).toBeInTheDocument();
  });

  it("opens directly on the given initial view (legacy quiz tab migration)", async () => {
    render(<MoreStudyPanel videoId="video-1" initialView="slides" />);

    expect(screen.getByRole("button", { name: "课件" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(await screen.findByText("课件内容")).toBeInTheDocument();
  });
});
