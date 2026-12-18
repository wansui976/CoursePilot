import { ipc } from "@/lib/ipc";
import { isAndroid, isIOS } from "@/lib/platform";
import { clearImportProbeCache } from "@/lib/importProbeCache";
import { errorFixFor } from "@/lib/errors";
import { useAssistantUi } from "@/stores/assistant";

export type ImportSource = "local" | "folder" | "cable" | "document" | "bilibili" | "remote" | "processing";
export type RepairAction = "retry" | "refresh" | "repick" | "login" | "storage" | "network" | "asr" | "llm" | "manual";
type Tool = () => unknown;

export interface RepairTask {
  source: ImportSource;
  error: unknown;
  retry: Tool;
  repick?: Tool;
  login?: Tool;
  stage?: string;
  shortLink?: boolean;
}

// 只传命中的固定词，不传匹配片段。原始错误可能含路径、签名 URL、用户输入和请求头。
const features: Record<string, RegExp> = {
  database: /sqlite|database|数据库/, read: /read|读取/, write: /write|写入/,
  copy: /copy|拷贝|复制/, decode: /decode|codec|解码/, metadata: /metadata|probe|探测/,
  extract: /extract|提取/, subtitle: /subtitle|字幕/, audio: /audio|音频|asr/,
  video: /video|视频/, model: /model|模型/, proxy: /proxy|代理/, tls: /tls|ssl|certificate|证书/,
  http: /http|server|服务器/, expired: /expired|过期/, incomplete: /incomplete|partial|截断/,
  busy: /busy|占用/, format: /format|格式/, auth: /auth|登录|cookie/, memory: /memory|内存/,
  cache: /cache|缓存/,
};

async function plan(task: RepairTask): Promise<RepairAction> {
  if (task.shortLink) return "retry";
  const { source, error, stage, login, repick } = task;
  const text = (error instanceof Error ? error.message : String(error)).toLowerCase();
  const remote = source === "bilibili" || source === "remote";
  const fallback = remote ? "refresh" : "retry";
  if (/enospc|no space|disk (is )?full|storage full|空间不足|磁盘已满|存储空间不够/.test(text)) return "storage";
  if (/unsupported_media_format|invalid data found|不支持的格式|文件已损坏/.test(text)) return "manual";
  if (repick && /eacces|eperm|permission|access (is )?denied|securityexception|enoent|not found|权限|拒绝访问|不存在/.test(text)) return "repick";
  if (source === "bilibili" && login && /401|403|412|login|cookie|登录|风控|initial state|forbidden|precondition/.test(text)) {
    const valid = await ipc.tools.bilibiliLoginState().catch(() => null);
    return valid === true ? "refresh" : "login";
  }
  if (source === "processing") {
    if (/asr|transcri|whisper|语音识别/.test(stage ?? "") || /asr|whisper|语音识别/.test(text)) {
      if (await ipc.pipeline.asrReady().catch(() => null) === false) return "asr";
    }
    const fix = errorFixFor(error);
    if (fix) return fix;
  }
  if (/429|too many requests|限流/.test(text)) return "manual";
  if (remote && typeof navigator !== "undefined" && navigator.onLine === false) return "network";
  if (/sqlite_busy|database is locked|ebusy|eagain|temporarily unavailable|数据库被锁/.test(text)) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return "retry";
  }
  if (/timeout|timed out|network|connection|econn|incompleteread|expired|超时|网络|断开|过期/.test(text)) return fallback;

  const actions: RepairAction[] = ["retry", "manual", "storage"];
  if (remote) actions.push("refresh", "network");
  if (repick) actions.push("repick");
  if (login) actions.push("login");
  if (source === "processing") actions.push("asr", "llm", "network");
  const signals = Object.keys(features).filter((key) => features[key].test(text)).slice(0, 9);
  if (!signals.length) signals.push("unknown");
  try {
    signals.unshift(isAndroid() ? "android" : isIOS() ? "ios" : "desktop");
    const choice = await ipc.assistant.repairImport(source, signals, actions, useAssistantUi.getState().modelProfileId);
    return actions.find((action) => action === choice) ?? fallback;
  } catch {
    return fallback;
  }
}

export async function repairImport(task: RepairTask, signal: AbortSignal) {
  const action = await plan(task);
  if (signal.aborted) return;
  if (action === "storage") {
    const usage = await ipc.app.storageUsage().catch(() => null);
    return { action, bytes: usage?.total_bytes };
  }
  if (action === "login" || action === "refresh") clearImportProbeCache();
  if (action === "retry" || action === "refresh") await task.retry();
  if (action === "repick") await task.repick?.();
  if (action === "login") await task.login?.();
  return { action };
}
