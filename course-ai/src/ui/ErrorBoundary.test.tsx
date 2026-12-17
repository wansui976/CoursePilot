import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "./ErrorBoundary";

let shouldThrow = true;

function Bomb({ label = "内容" }: { label?: string }) {
  if (shouldThrow) throw new Error("渲染炸了");
  return <p>{label}</p>;
}

describe("ErrorBoundary", () => {
  beforeEach(() => {
    shouldThrow = true;
    // React 会把接住的错误再打一遍到 console.error，测试里静音。
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("子组件出错时只换掉这一块，旁边照常渲染", () => {
    render(
      <div>
        <ErrorBoundary scope="test">
          <Bomb />
        </ErrorBoundary>
        <p>旁边的界面</p>
      </div>,
    );
    expect(screen.getByText("这块界面出错了")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("渲染炸了");
    expect(screen.getByText("旁边的界面")).toBeInTheDocument();
  });

  it("点「重试」重新渲染子组件", () => {
    render(
      <ErrorBoundary scope="test">
        <Bomb />
      </ErrorBoundary>,
    );
    shouldThrow = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(screen.getByText("内容")).toBeInTheDocument();
  });

  it("resetKey 变了自动再试", () => {
    const { rerender } = render(
      <ErrorBoundary scope="test" resetKey="a">
        <Bomb />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toBeInTheDocument();
    shouldThrow = false;
    rerender(
      <ErrorBoundary scope="test" resetKey="b">
        <Bomb label="换了视频" />
      </ErrorBoundary>,
    );
    expect(screen.getByText("换了视频")).toBeInTheDocument();
  });

  it("给了 fallback 就用它", () => {
    render(
      <ErrorBoundary scope="test" fallback={() => <span>收起了</span>}>
        <Bomb />
      </ErrorBoundary>,
    );
    expect(screen.getByText("收起了")).toBeInTheDocument();
  });
});
