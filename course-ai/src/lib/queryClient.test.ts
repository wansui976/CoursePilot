import { describe, expect, it, vi } from "vitest";
import { createQueryClient } from "./queryClient";

describe("createQueryClient", () => {
  it("查询失败不自动重试，第一次失败就把错误交给界面", async () => {
    const client = createQueryClient();
    const queryFn = vi.fn().mockRejectedValue(new Error("not found: video"));
    await expect(client.fetchQuery({ queryKey: ["x"], queryFn })).rejects.toThrow("not found");
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(client.getDefaultOptions().queries?.retry).toBe(false);
  });
});
