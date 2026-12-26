import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { LoadFailed } from "./LoadFailed";

describe("LoadFailed", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  it("写出看得懂的原因，点「重试」再读一次", () => {
    const retry = vi.fn();
    render(<LoadFailed error="database is locked" onRetry={retry} />);

    const alert = screen.getByRole("alert");
    expect(within(alert).getByRole("heading", { name: "没读出来" })).toBeInTheDocument();
    expect(alert).toHaveTextContent("资料库正忙");
    fireEvent.click(within(alert).getByRole("button", { name: "重试" }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("标题可以换成说得更准的那句", () => {
    render(<LoadFailed title="课程没读出来" error="timed out" onRetry={() => {}} />);
    expect(screen.getByRole("heading", { name: "课程没读出来" })).toBeInTheDocument();
  });
});
