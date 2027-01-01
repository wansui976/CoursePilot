import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { tauriInvoke } = vi.hoisted(() => ({ tauriInvoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriInvoke }));

import { describeError, logClientError, startClientLog } from "./clientLog";
import { invoke } from "./ipc/invoke";

const logged = () =>
  tauriInvoke.mock.calls
    .filter(([cmd]) => cmd === "cmd_log_client_errors")
    .flatMap(([, args]) => (args as { errors: { source: string; message: string }[] }).errors);

describe("clientLog", () => {
  let stop: () => void = () => {};

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    tauriInvoke.mockReset().mockResolvedValue(null);
  });

  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  it("没打开之前什么都不发", () => {
    logClientError("cmd_x", "坏了");
    vi.runAllTimers();
    expect(tauriInvoke).not.toHaveBeenCalled();
  });

  it("命令失败记下命令名和原因，不记参数；取消的不记", async () => {
    stop = startClientLog();
    tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "cmd_fail") throw { kind: "database", message: "no such column" };
      if (cmd === "cmd_stop") throw { kind: "cancelled", message: "已取消" };
      return null;
    });
    await expect(invoke("cmd_fail", { title: "张三的高数" })).rejects.toThrow("no such column");
    await expect(invoke("cmd_stop")).rejects.toThrow();
    vi.runAllTimers();
    expect(logged()).toEqual([{ source: "cmd_fail", message: "no such column" }]);
  });

  it("一样的只记一次，同一处一分钟最多五条，过了一分钟重新数", () => {
    stop = startClientLog();
    logClientError("a", "同一句");
    logClientError("a", "同一句");
    for (let i = 0; i < 10; i += 1) logClientError("b", `第 ${i} 句`);
    vi.runAllTimers();
    expect(logged().filter((entry) => entry.source === "a")).toHaveLength(1);
    expect(logged().filter((entry) => entry.source === "b")).toHaveLength(5);
    vi.setSystemTime(1_100_000);
    logClientError("a", "同一句");
    vi.runAllTimers();
    expect(logged().filter((entry) => entry.source === "a")).toHaveLength(2);
  });

  it("没人接的异常也记，ResizeObserver 的提醒和已经记过的命令失败不记", () => {
    stop = startClientLog();
    window.dispatchEvent(new ErrorEvent("error", { message: "x is not a function", error: new TypeError("x is not a function") }));
    window.dispatchEvent(new ErrorEvent("error", { message: "ResizeObserver loop completed with undelivered notifications." }));
    const appError = Object.assign(new Error("连不上"), { name: "AppError" });
    const rejection = new Event("unhandledrejection") as Event & { reason: unknown };
    rejection.reason = appError;
    window.dispatchEvent(rejection);
    vi.runAllTimers();
    expect(logged()).toHaveLength(1);
    expect(logged()[0].source).toBe("window");
    expect(logged()[0].message).toMatch(/^TypeError: x is not a function/);
  });

  it("报错带上堆栈头几行，不重复写那句话", () => {
    const error = new Error("坏了");
    error.stack = "Error: 坏了\n    at a (x.js:1:2)\n    at b (x.js:3:4)";
    expect(describeError(error, "\n    at Panel\n    at Home")).toBe(
      "Error: 坏了\nat a (x.js:1:2)\nat b (x.js:3:4)\nat Panel\nat Home",
    );
    expect(describeError("一句话")).toBe("一句话");
  });
});
