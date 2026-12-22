import "@testing-library/jest-dom/vitest";
import "@/i18n";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SrsParamsInfo } from "@/lib/ipc";

const { srsApi, settingsApi } = vi.hoisted(() => ({
  settingsApi: { get: vi.fn(), set: vi.fn() },
  srsApi: {
    paramsInfo: vi.fn<() => Promise<SrsParamsInfo>>(),
    optimize: vi.fn(),
    resetParams: vi.fn(),
  },
}));
vi.mock("@/lib/ipc", () => ({ ipc: { srs: srsApi, settings: settingsApi } }));

import { ReviewScheduleGroup } from "./ReviewScheduleGroup";

const untrained: SrsParamsInfo = {
  trained: false,
  trainedAt: null,
  reviewCount: 0,
  cardCount: 0,
  rmse: null,
  previousRmse: null,
  availableItems: 20,
  minItems: 64,
};

describe("ReviewScheduleGroup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settingsApi.get.mockResolvedValue(null);
    settingsApi.set.mockResolvedValue(undefined);
  });

  it("记录不够时说还差多少次，训练按钮点不了", async () => {
    srsApi.paramsInfo.mockResolvedValue(untrained);
    render(<ReviewScheduleGroup />);
    expect(await screen.findByText("默认参数 · 再复习约 44 次就能按你的记录训练")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "按我的记录训练" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "恢复默认" })).not.toBeInTheDocument();
  });

  it("训练换上新参数后写出误差变化，并能恢复默认", async () => {
    srsApi.paramsInfo.mockResolvedValueOnce({ ...untrained, availableItems: 1200 });
    srsApi.optimize.mockResolvedValue({
      kind: "updated",
      rmse: 0.027,
      previousRmse: 0.041,
      reviewCount: 1500,
      cardCount: 300,
    });
    srsApi.paramsInfo.mockResolvedValueOnce({
      ...untrained,
      trained: true,
      trainedAt: Date.now(),
      reviewCount: 1500,
      cardCount: 300,
      rmse: 0.027,
      previousRmse: 0.041,
      availableItems: 1200,
    });
    render(<ReviewScheduleGroup />);
    expect(await screen.findByText("默认参数 · 已有 1,200 条复习记录可以训练")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "按我的记录训练" }));
    expect(
      await screen.findByText("已换上新参数，预测误差 4.1% → 2.7%，所有卡已重排"),
    ).toBeInTheDocument();
    expect(await screen.findByText(/按你的 1,500 次复习训练/)).toBeInTheDocument();
    expect(screen.getByText("已训练")).toBeInTheDocument();

    srsApi.resetParams.mockResolvedValue(undefined);
    srsApi.paramsInfo.mockResolvedValueOnce({ ...untrained, availableItems: 1200 });
    fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
    await waitFor(() => expect(srsApi.resetParams).toHaveBeenCalled());
    expect(await screen.findByText("已恢复默认参数，所有卡已重排")).toBeInTheDocument();
  });

  it("训练出来的不比现在准就不换", async () => {
    srsApi.paramsInfo.mockResolvedValue({ ...untrained, availableItems: 100 });
    srsApi.optimize.mockResolvedValue({ kind: "alreadyOptimal", rmse: 0.03 });
    render(<ReviewScheduleGroup />);
    fireEvent.click(await screen.findByRole("button", { name: "按我的记录训练" }));
    expect(await screen.findByText("现在这组参数已经够准，没有换")).toBeInTheDocument();
  });

  it("错题变式默认开，关掉就存成 false，存不上拨回来", async () => {
    srsApi.paramsInfo.mockResolvedValue(untrained);
    render(<ReviewScheduleGroup />);
    const flag = await screen.findByRole("switch", { name: "赢回错题要再做对一道变式题" });
    expect(flag).toBeChecked();
    fireEvent.click(flag);
    await waitFor(() => expect(settingsApi.set).toHaveBeenCalledWith("mistake_variant", "false"));
    expect(flag).not.toBeChecked();
    settingsApi.set.mockRejectedValueOnce(new Error("磁盘满了"));
    fireEvent.click(flag);
    expect(await screen.findByText(/磁盘满了/)).toBeInTheDocument();
    expect(flag).not.toBeChecked();
  });
});
