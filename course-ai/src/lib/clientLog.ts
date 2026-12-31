import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import type { ClientError } from "./ipc/bindings/ClientError";

/**
 * 界面这头出的错也写进本机日志（后端 `diagnostics`）：命令失败、渲染出错、没人接的异常。
 * 只在 `main.tsx` 里打开；单测里不打开，不会多出一次 invoke。参数一律不记，里面是课程内容。
 */

/** 一样的报错一分钟内只记一次，同一处一分钟最多记五条：死循环报错时别把日志刷满。 */
const WINDOW_MS = 60_000;
const MAX_PER_SOURCE = 5;
const FLUSH_MS = 500;
/** 和后端一次最多收几条一致。 */
const BATCH = 20;

let started = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let queue: ClientError[] = [];
let windowStart = 0;
let seen = new Set<string>();
let perSource = new Map<string, number>();

function flush() {
  timer = null;
  const errors = queue.splice(0, BATCH);
  if (errors.length === 0) return;
  if (queue.length > 0) timer = setTimeout(flush, FLUSH_MS);
  // 不走 `lib/ipc`：那里失败又会记一条。记不下来就算了。
  void Promise.resolve(tauriInvoke("cmd_log_client_errors", { errors })).catch(() => {});
}

/** `source` 是命令名或界面上的哪一块。 */
export function logClientError(source: string, message: string) {
  if (!started || !message) return;
  const now = Date.now();
  if (now - windowStart > WINDOW_MS) {
    windowStart = now;
    seen = new Set();
    perSource = new Map();
  }
  const key = `${source}\n${message}`;
  const count = perSource.get(source) ?? 0;
  if (seen.has(key) || count >= MAX_PER_SOURCE) return;
  seen.add(key);
  perSource.set(source, count + 1);
  queue.push({ source, message });
  timer ??= setTimeout(flush, FLUSH_MS);
}

/** 报错那句话，加上堆栈最上面几行（正式版里是「index-xxx.js:12:345」，对得上源码）。 */
export function describeError(error: unknown, componentStack?: string | null): string {
  if (!(error instanceof Error)) return String(error);
  const head = `${error.name}: ${error.message}`;
  // WebKit 的堆栈不带报错那句，Chromium 的带：都只要后面几行位置。
  const frames = (error.stack ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !head.startsWith(line) && !line.startsWith(head.split("\n")[0]))
    .slice(0, 4);
  const parents = (componentStack ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 3);
  return [head, ...frames, ...parents].join("\n");
}

/** 浏览器自己的提醒，不是出错。 */
const HARMLESS = /ResizeObserver loop/;

/** 开始记，返回停下来的函数。 */
export function startClientLog(): () => void {
  started = true;
  windowStart = 0;
  const onError = (event: ErrorEvent) => {
    if (HARMLESS.test(event.message)) return;
    logClientError("window", event.error instanceof Error ? describeError(event.error) : event.message);
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    // 命令失败在 `lib/ipc` 里已经记过，带着命令名。
    if (event.reason instanceof Error && event.reason.name === "AppError") return;
    // 换了视频、关了面板时取消的请求。
    if (event.reason instanceof Error && event.reason.name === "AbortError") return;
    logClientError("promise", describeError(event.reason));
  };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    started = false;
    if (timer) clearTimeout(timer);
    timer = null;
    queue = [];
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}
