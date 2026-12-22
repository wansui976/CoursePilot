/**
 * 后端 `AppError` 在前端的样子（Rust 侧见 `src-tauri/src/error.rs`）。
 *
 * 后端把错误序列化成 `{ kind, message }`；`message` 就是以前整串返回的那句话。
 * 要按错误类型分支（是不是取消了、要不要重新登录），看 `kind`，不要匹配中文文案：
 * 文案会改、会翻译，类型不会。
 */

/** 与 `AppError::kind` 一一对应；`unknown` 是不经 `AppError` 的报错（插件、Tauri 自己）。 */
export type AppErrorKind =
  | "database"
  | "migration"
  | "io"
  | "json"
  | "config"
  | "not_found"
  | "pipeline"
  | "permanent"
  | "account"
  | "cancelled"
  | "conflict"
  | "login_expired"
  | "other"
  | "unknown";

const KINDS: ReadonlySet<string> = new Set<AppErrorKind>([
  "database",
  "migration",
  "io",
  "json",
  "config",
  "not_found",
  "pipeline",
  "permanent",
  "account",
  "cancelled",
  "conflict",
  "login_expired",
  "other",
  "unknown",
]);

export class AppError extends Error {
  readonly kind: AppErrorKind;

  constructor(kind: AppErrorKind, message: string) {
    super(message);
    this.name = "AppError";
    this.kind = kind;
  }

  /**
   * 只给那句话本身。以前后端直接抛字符串，不少地方写的是 `String(error)`，
   * 换成 Error 之后不能平白多出「AppError: 」前缀。
   */
  override toString(): string {
    return this.message;
  }
}

function kindOf(value: unknown): AppErrorKind {
  return typeof value === "string" && KINDS.has(value) ? (value as AppErrorKind) : "unknown";
}

/** 把 invoke 的拒绝值（或事件里带的 `{ kind, message }`）统一成 `AppError`。 */
export function toAppError(raw: unknown): AppError {
  if (raw instanceof AppError) return raw;
  if (raw instanceof Error) return new AppError("unknown", raw.message);
  if (typeof raw === "string") return new AppError("unknown", raw);
  if (raw && typeof raw === "object" && typeof (raw as { message?: unknown }).message === "string") {
    const { kind, message } = raw as { kind?: unknown; message: string };
    return new AppError(kindOf(kind), message);
  }
  return new AppError("unknown", raw == null ? "" : String(raw));
}

/** `error` 是不是某一类后端错误。不是 `AppError` 的一律不算。 */
export function isAppError(error: unknown, kind: AppErrorKind): error is AppError {
  return error instanceof AppError && error.kind === kind;
}
