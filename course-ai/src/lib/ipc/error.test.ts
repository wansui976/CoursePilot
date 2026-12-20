import { beforeEach, describe, expect, it, vi } from "vitest";

const tauriInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => tauriInvoke(...args) }));

import { AppError, isAppError, toAppError } from "./error";
import { invoke } from "./invoke";

describe("toAppError", () => {
  it("reads the backend's { kind, message }", () => {
    const error = toAppError({ kind: "cancelled", message: "分析已取消" });
    expect(error).toBeInstanceOf(AppError);
    expect(error.kind).toBe("cancelled");
    expect(error.message).toBe("分析已取消");
  });

  it("treats plain strings and unknown kinds as unknown, keeping the text", () => {
    expect(toAppError("plugin failed")).toMatchObject({ kind: "unknown", message: "plugin failed" });
    expect(toAppError({ kind: "brand_new", message: "x" })).toMatchObject({ kind: "unknown", message: "x" });
    expect(toAppError(new Error("boom"))).toMatchObject({ kind: "unknown", message: "boom" });
  });

  it("stringifies to the bare message, as the old string errors did", () => {
    const error = toAppError({ kind: "not_found", message: "not found: video 1" });
    expect(String(error)).toBe("not found: video 1");
    expect(`${error}`).toBe("not found: video 1");
  });
});

describe("isAppError", () => {
  it("matches only AppErrors of that kind", () => {
    expect(isAppError(new AppError("conflict", "x"), "conflict")).toBe(true);
    expect(isAppError(new AppError("other", "x"), "conflict")).toBe(false);
    expect(isAppError("文件已被外部修改", "conflict")).toBe(false);
    expect(isAppError(new Error("x"), "unknown")).toBe(false);
  });
});

describe("invoke", () => {
  beforeEach(() => {
    tauriInvoke.mockReset();
  });

  it("passes results through", async () => {
    tauriInvoke.mockResolvedValue(42);
    await expect(invoke("cmd_x", { a: 1 })).resolves.toBe(42);
    expect(tauriInvoke).toHaveBeenCalledWith("cmd_x", { a: 1 });
  });

  it("rejects with an AppError carrying the backend kind", async () => {
    tauriInvoke.mockImplementation(() =>
      Promise.reject({ kind: "login_expired", message: "config error: 超星登录已失效" }),
    );
    let error: unknown;
    try {
      await invoke("cmd_x");
    } catch (e) {
      error = e;
    }
    expect(isAppError(error, "login_expired")).toBe(true);
    expect(String(error)).toBe("config error: 超星登录已失效");
  });
});
