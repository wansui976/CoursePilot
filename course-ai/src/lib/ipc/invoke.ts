import { invoke as tauriInvoke, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import { logClientError } from "../clientLog";
import { toAppError } from "./error";

/**
 * 调后端命令。和 Tauri 的 `invoke` 一样，只是失败时抛出的一定是 `AppError`，
 * 调用方可以用 `isAppError(error, "cancelled")` 这类判断，不必匹配报错文字。
 */
export async function invoke<T>(
  ...params: [cmd: string, args?: InvokeArgs, options?: InvokeOptions]
): Promise<T> {
  try {
    // 原样转发参数个数：没给 args / options 就不要多传 undefined。
    return await tauriInvoke<T>(...params);
  } catch (raw) {
    const error = toAppError(raw);
    if (error.kind !== "cancelled") logClientError(params[0], error.message);
    throw error;
  }
}
