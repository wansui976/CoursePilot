import i18n from "@/i18n";

/**
 * 把后端/工具链抛出的原始报错（Rust AppError 文案、yt-dlp/ffmpeg 输出、HTTP 状态等）
 * 映射成当前语言可读、带下一步建议的提示。识别不了的原文原样返回，避免吞掉有用信息。
 *
 * 仅用于「展示」；需要按错误类型分支处理的逻辑（如 B站 412 引导重导 cookie）请
 * 直接匹配原始报错，不要依赖这里的输出文案。
 */
/**
 * 报错文本里有没有出现某个 HTTP 状态码。
 *
 * 必须按整词匹配，不能用 includes。报错里常带着 id——`not found: video a4028f3c-…`
 * 这样的 uuid 是十六进制，含着 402 / 401 / 412 的概率各在千分之七上下，
 * 一旦撞上，「找不到视频」就会被翻译成「账户余额不足」，比不翻译糟得多。
 */
function hasStatus(text: string, code: number): boolean {
  return new RegExp(`(?<![0-9a-z])${code}(?![0-9a-z])`).test(text);
}

function languageOf(language?: string) {
  const candidate = language ?? i18n.language;
  return candidate?.toLowerCase().startsWith("en") ? "en" : "zh-CN";
}

function translated(key: string, language: string): string {
  return i18n.t(`errors.${key}`, { lng: language });
}

export function humanizeError(error: unknown, language?: string): string {
  const locale = languageOf(language);
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : error == null
          ? ""
          : String(error);
  if (!raw.trim()) return translated("unknown", locale);
  // 后端的配置类错误（AppError::Config）本来就是写给用户看的中文说明，原样显示。
  // 套用下面的关键词归类反而会说错：「有模型在下载……」会被归成「视频下载失败，请检查链接」。
  const configMessage = raw.match(/^config error:\s*([\s\S]+)$/)?.[1]?.trim();
  if (configMessage && /[\u4e00-\u9fff]/.test(configMessage)) return configMessage;
  const s = raw.toLowerCase();

  // B站登录态失效 / 触发风控（HTTP 412）——放在通用 403/forbidden 之前判断。
  if (
    (s.includes("bilibili") || s.includes("b站") || s.includes("cookie")) &&
    (hasStatus(s, 412) ||
      s.includes("precondition") ||
      s.includes("login") ||
      s.includes("需要登录") ||
      s.includes("风控") ||
      // 未登录时 B 站返回风控页，yt-dlp 报「拿不到页面数据」——不是链接坏了。
      s.includes("unable to extract initial state"))
  ) {
    return translated("bilibiliLogin", locale);
  }
  if (hasStatus(s, 412) || s.includes("precondition")) {
    return translated("precondition", locale);
  }

  // 余额耗尽（402）和「密钥无效」是两回事：密钥是对的，就是没钱了，让人去检查
  // 设置只会白跑一趟。必须排在下面那条之前——后端给的提示里就带着「API Key」四个字。
  if (
    hasStatus(s, 402) ||
    s.includes("payment required") ||
    s.includes("insufficient balance") ||
    s.includes("insufficient_quota") ||
    s.includes("exceeded your current quota") ||
    s.includes("余额")
  ) {
    return translated("quota", locale);
  }
  if (
    s.includes("api key") ||
    s.includes("apikey") ||
    s.includes("unauthorized") ||
    hasStatus(s, 401) ||
    s.includes("no profile") ||
    s.includes("未配置")
  ) {
    return translated("apiKey", locale);
  }
  // 视频流传输到一半被 CDN 掐断（B 站常见）。链接本身没问题，不能落到下面的
  // 「请检查链接」兜底；报错里还常带 Connection reset，也得排在「网络」之前。
  if (
    s.includes("中途被服务器断开") ||
    s.includes("more expected") ||
    s.includes("incompleteread")
  ) {
    return translated("downloadInterrupted", locale);
  }
  // iOS 原生层打不开选中的视频（MKV、WebM 等）。原文是 AVFoundation 的 Cannot Open，看不懂。
  if (s.includes("unsupported_media_format")) {
    return translated("unsupportedMediaFormat", locale);
  }
  // 数据线导入：勾选之后、导入之前，文件在电脑那头被删了或挪走了（iOS / Android 原生层的两种说法）。
  if (s.includes("cable_file_missing") || s.includes("moved or deleted before it could be imported")) {
    return translated("cableFileMissing", locale);
  }
  if (s.includes("cable_folder_unavailable")) {
    return translated("cableFolderUnavailable", locale);
  }
  if (s.includes("大模型请求超时")) {
    return translated("longTimeout", locale);
  }
  if (s.includes("timeout") || s.includes("timed out") || s.includes("超时")) {
    return translated("timeout", locale);
  }
  if (
    s.includes("network") ||
    s.includes("connect") ||
    s.includes("fetch") ||
    s.includes("dns") ||
    // reqwest 的顶层说法（「error sending request for url (…)」）。不合这一句，
    // 后端连不上时这串原始英文连同带签名的长地址会原样摆到界面上。
    s.includes("error sending request")
  ) {
    return translated("network", locale);
  }
  // 视频网站（YouTube 最常见）限流：yt-dlp 报 HTTP Error 429 / Too Many Requests。
  if (s.includes("http error 429") || s.includes("too many requests")) {
    return translated("siteRateLimited", locale);
  }
  if (s.includes("rate") && s.includes("limit")) {
    return translated("rateLimit", locale);
  }
  // SQLite 被别的写入占着（同步、批量处理、另开了一个窗口）：等一下就好。
  if (s.includes("database is locked") || s.includes("database table is locked")) {
    return translated("databaseBusy", locale);
  }
  if (s.includes("no space") || s.includes("磁盘") || s.includes("disk full")) {
    return translated("disk", locale);
  }
  // Windows 的权限错误是「拒绝访问。 (os error 5)」（英文系统上是 Access is denied）。
  // 错误码要连括号一起比：os error 50、53 是别的错误。
  if (
    s.includes("permission denied") ||
    s.includes("权限") ||
    s.includes("eacces") ||
    s.includes("拒绝访问") ||
    s.includes("access is denied") ||
    s.includes("(os error 5)")
  ) {
    return translated("permission", locale);
  }
  if (s.includes("ffmpeg")) {
    return translated("ffmpeg", locale);
  }
  // yt-dlp / 下载类失败（放在具体分支之后兜底）。
  // 识别模型下载失败另有说明（哪个文件、所有下载源都失败了），不能说成「视频下载失败、检查链接」。
  if (
    s.includes("yt-dlp") ||
    ((s.includes("download") || s.includes("下载")) && !s.includes("模型") && !s.includes("model"))
  ) {
    return translated("download", locale);
  }
  return raw;
}

/**
 * 一行小字、一句提示里写的报错。后端特意写成中文的那句原样给（只去掉「config error: 」这类前缀）：
 * 登录、下载模型、运行代码这些地方的说明比 `humanizeError` 归的类具体，归了类反而看不出该怎么办。
 * 数据库、文件这类没经手写过的英文原话才过 `humanizeError`。
 */
export function errorText(error: unknown, language?: string): string {
  const raw = error instanceof Error ? error.message : error == null ? "" : String(error);
  // Windows 的文件错误本身就是中文（「拒绝访问。 (os error 5)」），所以先看前缀、再看有没有中文。
  if (/^(?:(?:database|migration|io|json) error|not found):/.test(raw)) return humanizeError(raw, language);
  const said = raw.replace(/^config error:\s*/, "").trim();
  return /[\u4e00-\u9fff]/.test(said) ? said : humanizeError(raw, language);
}

/** 报错能靠改设置解决时，指向哪个设置分类。 */
export type ErrorFix = "llm" | "asr";

/** ChatGPT 里看用量、调整给其他应用的额度的页面（和后端 `chatgpt::USAGE_URL` 一致）。 */
export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";

/** ChatGPT 套餐额度用完的报错（后端写进了用量页地址）：界面上给「管理用量」。 */
export function isChatGptUsageLimit(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return raw.includes(CHATGPT_USAGE_URL);
}

/**
 * 判断这条报错的「下一步」是不是去改设置，以及去哪一页。
 * 语音识别的密钥错误里也带着「API Key」，所以先认语音识别、再认大模型。
 * 网络、超时这类不是配置问题的，一律不给（给了只会让人白跑一趟设置页）。
 */
export function errorFixFor(error: unknown): ErrorFix | null {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const s = raw.toLowerCase();
  if (!s.trim()) return null;
  // ChatGPT 套餐：额度用完（可以换成用自己 Key 的模型）、登录失效、没允许用套餐，都在「大模型」那页处理。
  // 放在限流判断前面：额度用完的应答是 429，但下一步正是去换模型。
  if (s.includes("chatgpt") && (s.includes(CHATGPT_USAGE_URL) || s.includes("大模型") || s.includes("api key"))) {
    return "llm";
  }
  // Hugging Face 登录过期：回到那份配置重新登录。
  if (s.includes("hugging face") && s.includes("重新登录")) return "llm";
  // 本机小模型还没下载、起不来、做不了这一步（后端 `llm/local.rs`，都写着「设置 → 大模型」）。
  if (s.includes("本机小模型") && s.includes("大模型")) return "llm";
  // 余额不足 / 配额 / 限流不是「去设置里填 Key」能解决的，别把人引到设置页。
  if (
    hasStatus(s, 402) ||
    hasStatus(s, 429) ||
    s.includes("quota") ||
    s.includes("insufficient balance") ||
    s.includes("余额")
  ) {
    return null;
  }
  const configLike =
    s.includes("api key") ||
    s.includes("apikey") ||
    s.includes("未配置") ||
    s.includes("尚未配置") ||
    s.includes("鉴权") ||
    s.includes("unauthorized") ||
    hasStatus(s, 401) ||
    s.includes("no profile") ||
    s.includes("model");
  if (!configLike) return null;
  if (
    s.includes("语音识别") ||
    s.includes("百炼") ||
    s.includes("dashscope") ||
    s.includes("volcengine") ||
    s.includes("火山") ||
    s.includes("whisper")
  ) {
    return "asr";
  }
  if (
    s.includes("大模型") ||
    s.includes("llm") ||
    s.includes("profile") ||
    s.includes("api key") ||
    s.includes("apikey") ||
    s.includes("unauthorized") ||
    hasStatus(s, 401)
  ) {
    return "llm";
  }
  return null;
}
