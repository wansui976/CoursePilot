import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ShellContext, type Shell } from "@/app/shell";
import { Menu, MenuItem } from "./menu";

const phoneShell = { isPhoneDevice: true, compactOverlays: true } as unknown as Shell;

describe("Menu 往下展开时不伸出屏幕底边", () => {
  function open(top: number, height: number) {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => ({ top, height, bottom: top + height, left: 0, right: 200, width: 200, x: 0, y: top, toJSON: () => ({}) }),
    );
    render(
      <Menu aria-label="操作">
        <MenuItem>改名</MenuItem>
      </Menu>,
    );
    vi.restoreAllMocks();
    return screen.getByRole("menu", { name: "操作" });
  }

  it("放得下就不动；放不下整块往上挪；比屏幕还高才限高、在菜单里滚", () => {
    const screenHeight = window.innerHeight;
    const fits = open(100, 200);
    expect(fits.style.maxHeight).toBe("");
    expect(fits.style.translate).toBe("");
    cleanup();
    const moved = open(screenHeight - 40, 300);
    expect(moved.style.translate).toBe("0 -268px");
    expect(moved.style.maxHeight).toBe("");
    cleanup();
    const tall = open(100, screenHeight);
    expect(tall.style.translate).toBe("0 -92px");
    expect(tall.style.maxHeight).toBe(`${screenHeight - 16}px`);
    expect(tall.style.overflowY).toBe("auto");
  });

  it("页面底部有底栏时停在底栏上面", () => {
    const tabs = document.createElement("nav");
    tabs.className = "ca-bottom-tab";
    document.body.append(tabs);
    // 测试里每个元素量出来都一样高：底栏顶边就是菜单顶边，整块挪到它上面。
    const menu = open(500, 100);
    expect(menu.style.translate).toBe("0 -108px");
    tabs.remove();
  });
});

describe("Menu 在手机上呈现为底部弹层", () => {
  it("挂到 body，点菜单项不会触发调用方的「点外面收起」", () => {
    const outside = vi.fn();
    document.addEventListener("pointerdown", outside);
    const onPick = vi.fn();
    render(
      <ShellContext.Provider value={phoneShell}>
        <div data-testid="host">
          <Menu aria-label="操作" onClose={vi.fn()}>
            <MenuItem onClick={onPick}>改名</MenuItem>
          </Menu>
        </div>
      </ShellContext.Provider>,
    );
    const menu = screen.getByRole("menu", { name: "操作" });
    expect(menu).toHaveAttribute("data-sheet");
    expect(screen.getByTestId("host")).not.toContainElement(menu);
    const item = screen.getByRole("menuitem", { name: "改名" });
    fireEvent.pointerDown(item);
    fireEvent.click(item);
    expect(outside).not.toHaveBeenCalled();
    expect(onPick).toHaveBeenCalled();
    document.removeEventListener("pointerdown", outside);
  });

  it("点遮罩关闭", () => {
    const onClose = vi.fn();
    render(
      <ShellContext.Provider value={phoneShell}>
        <Menu aria-label="操作" onClose={onClose}>
          <MenuItem>改名</MenuItem>
        </Menu>
      </ShellContext.Provider>,
    );
    fireEvent.click(document.querySelector(".ca-menu-scrim")!);
    expect(onClose).toHaveBeenCalled();
  });

  it("桌面（不在叠放布局）保持原样的就地下拉", () => {
    render(
      <div data-testid="host">
        <Menu aria-label="操作" className="absolute">
          <MenuItem>改名</MenuItem>
        </Menu>
      </div>,
    );
    const menu = screen.getByRole("menu", { name: "操作" });
    expect(menu).not.toHaveAttribute("data-sheet");
    expect(screen.getByTestId("host")).toContainElement(menu);
    expect(menu).toHaveClass("absolute");
  });
});
