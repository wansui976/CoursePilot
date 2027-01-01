import { onlineManager } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "./queryClient";

describe("createQueryClient", () => {
  afterEach(() => onlineManager.setOnline(true));

  it("断网时本机的数据照样读、照样存", async () => {
    onlineManager.setOnline(false);
    const client = createQueryClient();
    await expect(client.fetchQuery({ queryKey: ["x"], queryFn: () => 1 })).resolves.toBe(1);
    const save = client.getMutationCache().build(client, { mutationFn: async () => 2 });
    await expect(save.execute(undefined)).resolves.toBe(2);
  });

  it("查询失败不自动重试，第一次失败就把错误交给界面", async () => {
    const client = createQueryClient();
    const queryFn = vi.fn().mockRejectedValue(new Error("not found: video"));
    await expect(client.fetchQuery({ queryKey: ["x"], queryFn })).rejects.toThrow("not found");
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(client.getDefaultOptions().queries?.retry).toBe(false);
  });
});
