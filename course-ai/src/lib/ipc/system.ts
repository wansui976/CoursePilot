/** 应用级能力：窗口/退出、云同步、密钥、开发日志、系统通知、设置、语音模型、备份与外部工具。 */
import { invoke } from "./invoke";
import { listen } from "@tauri-apps/api/event";
import type {
  BilibiliFavoriteFolder,
  BilibiliFavoriteInfo,
  BilibiliFavoriteProbeEvent,
  BilibiliFavoriteProbeProgress,
  CleanupResult,
  ExplanationResult,
  PlaylistInfo,
  BilibiliHit,
  ProbeResult,
  StorageUsage,
  Video,
} from "../types";
import type { UiInfo } from "./bindings/UiInfo";
import type {
  McpStatus,
  UpdateCheck,
  WhisperModel,
  ModelsDir,
  PaddleOcrStatus,
  AiUsageRow,
  AiUsageSummary,
  ProviderBalance,
  ChatGptAccount,
  ChatGptLoginMode,
  ChatGptLoginStart,
  ChatGptLogoutResult,
  ChatGptOverview,
  BrowserLoginStart,
  CodeMissing,
  CodeRunEvent,
  CodeRunInput,
  CodeRuntimeStatus,
  CodeScanProgress,
  CodeScanReport,
  LectureCode,
  HuggingFaceAccount,
  LocalLlmSpeed,
  LocalLlmStatus,
  LocalRewriteOffer,
  LocalRewriteProgress,
  LocalRewriteReport,
  OpenRouterLoginKey,
  WorkBuddyAccount,
  WorkBuddyCheckinResult,
  WorkBuddyLoginStart,
  WorkBuddyOverview,
  QoderAccount,
  TraeAccount,
  BilibiliQrState,
  BilibiliQrTicket,
  CloudSyncProbeAccountChangeResult,
  CloudSyncStatus,
  CloudSyncProbeArmResult,
  CloudSyncProbeStatus,
  CloudSyncProbeStopResult,
  UrlImportEvent,
  ProxyProbe,
  ProxySettings,
  ProxyView,
  SemanticBackend,
  SemanticStatus,
  SemanticTest,
  RerankTest,
  RemoteSyncReport,
  RemoteSyncE2eeStatus,
  RemoteSyncStatus,
  RemoteSyncTest,
  LanShareStatus,
  RequestHeaders,
  WebDavEntry,
  WebDavSource,
} from "./types";

/** 窗外画得出来的几种天气（后端把 WMO 代码归成这几类）。 */
export type WeatherCondition = "clear" | "cloudy" | "overcast" | "fog" | "drizzle" | "rain" | "snow" | "thunder";

export interface WeatherNow {
  condition: WeatherCondition;
  is_day: boolean;
  temperature_c: number;
  /** 当地今天的日出、日落（毫秒时间戳）；拿不到为 null。 */
  sunrise_ms: number | null;
  sunset_ms: number | null;
  fetched_at: number;
}

export interface WeatherPlace {
  name: string;
  region: string;
  latitude: number;
  longitude: number;
}

/** 课桌窗外的天气（Open-Meteo，经后端请求；只发两位小数的坐标或城市名）。 */
export const weather = {
  now: (latitude: number, longitude: number): Promise<WeatherNow> =>
    invoke("cmd_weather_now", { latitude, longitude }),
  findPlace: (query: string, language: string): Promise<WeatherPlace[]> =>
    invoke("cmd_weather_find_place", { query, language }),
};

export const app = {
  exit: (): Promise<void> => invoke("cmd_exit_app"),
  // Android 的 AppPlugin 接管了系统返回键；根页面没有可退层级时退到后台（不结束进程）。
  moveToBackground: (): Promise<void> => invoke("plugin:mobile-files|move_task_to_back"),
  // 手机上现在连的是不是按流量计费的网络（手机数据、热点、低数据模式）。只在手机上调。
  networkInfo: (): Promise<{ metered: boolean }> => invoke("plugin:mobile-files|network_info"),
  // 问一次 GitHub 上的最新版本（只取版本号和发布页地址）。
  checkUpdate: (): Promise<UpdateCheck> => invoke("cmd_check_update"),
  // 后端连不上 GitHub 时 WebView 替它问到的最新版本，交给后端和正在运行的版本比。
  checkUpdateFromRelease: (tagName: string, htmlUrl: string): Promise<UpdateCheck> =>
    invoke("cmd_check_update_from_release", { tagName, htmlUrl }),
  /** 诊断信息（设置 → 关于）的全文：课名、文件位置、地址和 Key 都已经去掉。 */
  diagnosticsReport: (ui: UiInfo): Promise<string> => invoke("cmd_diagnostics_report", { ui }),
  /** 把看过的那份存成 .txt；不给位置就写进应用目录（手机上接着走系统分享）。返回存好的路径。 */
  saveDiagnostics: (content: string, dest?: string): Promise<string> =>
    invoke("cmd_save_diagnostics", { content, dest: dest ?? null }),
  /** 应用内自动更新：有签过名、能直接装的新版本时返回它（只有桌面；手机恒为 null）。 */
  updaterCheck: (): Promise<{ version: string; current: string } | null> => invoke("cmd_updater_check"),
  /** 下载、校验、安装并重启。进度见 `updater:progress` 事件。 */
  updaterInstall: (): Promise<void> => invoke("cmd_updater_install"),
  // 应用私有目录的占用明细（设置 → 存储）。手机上用来解释空间去哪了。
  storageUsage: (): Promise<StorageUsage> => invoke("cmd_storage_usage"),
  // 清掉升级前删除视频留下的、已经没有数据库行引用的媒体副本。
  cleanupOrphanMedia: (): Promise<CleanupResult> =>
    invoke("cmd_cleanup_orphan_media"),
};

/** 设置 → 接入其他 AI 工具（MCP）：本机只读接口的开关、状态和令牌（只在电脑上有）。 */
export const mcp = {
  status: (): Promise<McpStatus> => invoke("cmd_mcp_status"),
  setEnabled: (enabled: boolean): Promise<McpStatus> => invoke("cmd_mcp_set_enabled", { enabled }),
  resetToken: (): Promise<McpStatus> => invoke("cmd_mcp_reset_token"),
};

export const sync = {
  status: (): Promise<CloudSyncStatus> => invoke("cmd_sync_status"),
  start: (): Promise<CloudSyncStatus> => invoke("cmd_sync_start"),
  setEnabled: (enabled: boolean): Promise<CloudSyncStatus> =>
    invoke("cmd_sync_set_enabled", { enabled }),
  syncNow: (): Promise<CloudSyncStatus> => invoke("cmd_sync_now"),
  probe: (sessionCode?: string): Promise<CloudSyncProbeArmResult> =>
    invoke("cmd_sync_probe", { sessionCode }),
  confirmProbeAccountChange: (): Promise<CloudSyncProbeAccountChangeResult> =>
    invoke("cmd_sync_probe_confirm_account_change"),
  probeSend: (replay = false): Promise<CloudSyncProbeStatus> =>
    invoke("cmd_sync_probe_send", { replay }),
  probeStatus: (): Promise<CloudSyncProbeStatus> =>
    invoke("cmd_sync_probe_status"),
  probeStop: (): Promise<CloudSyncProbeStopResult> =>
    invoke("cmd_sync_probe_stop"),
};

export const secrets = {
  // 保存敏感凭证（ASR/OCR 密钥）到密钥存储。
  set: (name: string, value: string): Promise<void> =>
    invoke("cmd_set_secret", { name, value }),
  // 是否已配置某项凭证（只回布尔、不回读明文），供设置页显示「已配置」。
  has: (name: string): Promise<boolean> => invoke("cmd_has_secret", { name }),
};

/** 落库的大模型用量与估算花费（设置 → 大模型 → 用量与花费；视频概览底下那一行）。 */
export const aiUsage = {
  summary: (days = 30): Promise<AiUsageSummary> => invoke("cmd_ai_usage_summary", { days }),
  video: (videoId: string): Promise<AiUsageRow> => invoke("cmd_video_ai_usage", { videoId }),
  /** 模型配置里各家官方账号的余额（DeepSeek、Kimi、硅基流动、OpenRouter），登录了的 WorkBuddy 积分；一家都没配是空列表。 */
  providerBalances: (): Promise<ProviderBalance[]> => invoke("cmd_provider_balances"),
};

/**
 * ChatGPT 套餐（OpenAI 官方的「使用 ChatGPT 登录」）：浏览器里登录、看账号、开关「后台任务也用套餐」、退出。
 * 令牌存钥匙串，前端拿不到。
 */
export const chatgpt = {
  loginStart: (mode: ChatGptLoginMode = "default"): Promise<ChatGptLoginStart> =>
    invoke("cmd_chatgpt_login_start", { mode }),
  /** 浏览器里登录完了就返回账号，还在等是 null；失败（取消授权、换了账号……）抛出原因。 */
  loginPoll: (loginId: string): Promise<ChatGptAccount | null> =>
    invoke("cmd_chatgpt_login_poll", { loginId }),
  loginCancel: (loginId: string): Promise<void> => invoke("cmd_chatgpt_login_cancel", { loginId }),
  overview: (): Promise<ChatGptOverview> => invoke("cmd_chatgpt_overview"),
  setBackground: (allowed: boolean): Promise<void> =>
    invoke("cmd_chatgpt_set_background", { allowed }),
  logout: (): Promise<ChatGptLogoutResult> => invoke("cmd_chatgpt_logout"),
};

/**
 * Hugging Face（官方的「Sign in with HF」）：浏览器里登录、看账号、退出。登录了就用账号的推理额度，
 * 不用粘贴 Access Token。令牌存钥匙串，前端拿不到。
 */
export const huggingface = {
  loginStart: (): Promise<BrowserLoginStart> => invoke("cmd_huggingface_login_start"),
  /** 浏览器里登录完了就返回账号，还在等是 null；失败抛出原因。 */
  loginPoll: (loginId: string): Promise<HuggingFaceAccount | null> =>
    invoke("cmd_huggingface_login_poll", { loginId }),
  loginCancel: (loginId: string): Promise<void> =>
    invoke("cmd_huggingface_login_cancel", { loginId }),
  account: (): Promise<HuggingFaceAccount | null> => invoke("cmd_huggingface_account"),
  logout: (): Promise<void> => invoke("cmd_huggingface_logout"),
};

/** OpenRouter（官方的 OAuth PKCE）：在浏览器里授权，拿回一把 Key 填进配置。 */
export const openrouter = {
  loginStart: (): Promise<BrowserLoginStart> => invoke("cmd_openrouter_login_start"),
  /** 授权完了就返回 Key，还在等是 null；失败抛出原因。 */
  loginPoll: (loginId: string): Promise<OpenRouterLoginKey | null> =>
    invoke("cmd_openrouter_login_poll", { loginId }),
  loginCancel: (loginId: string): Promise<void> =>
    invoke("cmd_openrouter_login_cancel", { loginId }),
};

/** WorkBuddy 积分（非官方接口）：登录、积分、签到、退出。令牌存钥匙串，前端拿不到。 */
export const workbuddy = {
  loginStart: (): Promise<WorkBuddyLoginStart> => invoke("cmd_workbuddy_login_start"),
  /** 浏览器里确认了就返回账号，还没有是 null。 */
  loginPoll: (loginState: string): Promise<WorkBuddyAccount | null> =>
    invoke("cmd_workbuddy_login_poll", { loginState }),
  overview: (): Promise<WorkBuddyOverview> => invoke("cmd_workbuddy_overview"),
  checkin: (): Promise<WorkBuddyCheckinResult> => invoke("cmd_workbuddy_checkin"),
  logout: (): Promise<void> => invoke("cmd_workbuddy_logout"),
};

/** Qoder 积分（非官方接口）：用 PAT 登录、退出。PAT 存钥匙串，前端拿不到。 */
export const qoder = {
  login: (token: string, region: "cn" | "global"): Promise<QoderAccount> =>
    invoke("cmd_qoder_login", { token, region }),
  overview: (): Promise<QoderAccount | null> => invoke("cmd_qoder_overview"),
  logout: (): Promise<void> => invoke("cmd_qoder_logout"),
};

/** Trae 积分（非官方接口）：检测本机登录、导入凭据、退出。令牌存钥匙串。 */
export const trae = {
  importLocal: (): Promise<TraeAccount | null> => invoke("cmd_trae_import_local"),
  importJson: (credential: string): Promise<TraeAccount> =>
    invoke("cmd_trae_import_json", { credential }),
  overview: (): Promise<TraeAccount | null> => invoke("cmd_trae_overview"),
  logout: (): Promise<void> => invoke("cmd_trae_logout"),
};

// 发一条系统桌面通知（学习提醒）。触发时机与去重由前端决定。
export const notify = (title: string, body: string): Promise<void> =>
  invoke("cmd_notify", { title, body });

export const settings = {
  get: (key: string): Promise<string | null> =>
    invoke("cmd_get_setting", { key }),
  set: (key: string, value: string): Promise<void> =>
    invoke("cmd_set_setting", { key, value }),
};

export const whisper = {
  list: (): Promise<[WhisperModel, boolean][]> =>
    invoke("cmd_list_whisper_models"),
  download: (id: string): Promise<void> =>
    invoke("cmd_download_whisper_model", { id }),
  /** 识别模型存放在哪（可以换到别的盘，Windows 上默认在 C 盘）。 */
  modelsDir: (): Promise<ModelsDir> => invoke("cmd_get_models_dir"),
  /** 换存放目录，已下载的模型跟着搬过去（进度见 `models:move` 事件）；null = 恢复默认。 */
  setModelsDir: (path: string | null): Promise<ModelsDir> =>
    invoke("cmd_set_models_dir", { path }),
  /** 删掉一个已下载的识别模型（以后要用得重新下载）。 */
  deleteModel: (id: string): Promise<void> => invoke("cmd_delete_asr_model", { id }),
  /** 删掉不再使用的旧模型文件。 */
  deleteLegacyModels: (): Promise<ModelsDir> => invoke("cmd_delete_legacy_models"),
};

export const ocrModel = {
  status: (): Promise<PaddleOcrStatus> => invoke("cmd_paddle_ocr_status"),
  /** 下载（进度见 `ocr-model:download` 事件，字段同语音识别模型的下载事件）。 */
  download: (): Promise<void> => invoke("cmd_download_paddle_ocr"),
  /** 删掉模型；设置里正选着 PaddleOCR 时后端会改回本地 OCR。 */
  remove: (): Promise<void> => invoke("cmd_delete_paddle_ocr"),
};

export const backup = {
  create: (destinationPath: string | null): Promise<string> =>
    invoke("cmd_backup_database", { destinationPath }),
  restore: (sourcePath: string): Promise<{
    snapshotPath: string;
    requiresRestart: boolean;
    restartRequested: boolean;
  }> => invoke("cmd_restore_database", { sourcePath }),
  /** 等待重启的恢复任务；`lastError` 是上一次启动时没恢复成的原因。没有任务时为 null。 */
  pendingStatus: (): Promise<{ lastError: string | null } | null> =>
    invoke("cmd_pending_restore_status"),
  /** 取消等待中的恢复任务，当前数据库不动。 */
  cancelPending: (): Promise<void> => invoke("cmd_cancel_pending_restore"),
};

export const tools = {
  ocr: (
    videoId: string,
    atMs: number,
    x = 0,
    y = 0,
    w = 0,
    h = 0,
  ): Promise<string> =>
    invoke("cmd_ocr_region", { videoId, atMs, x, y, w, h }),
  /** 对一张图（data URL）跑当前设置的 OCR 引擎：拍题找讲解先认出题目文字。 */
  ocrImage: (image: string): Promise<string> => invoke("cmd_ocr_image", { image }),
  /** 拍题找讲解：题目文字（可选附原图）在整门课里讲在哪。 */
  findExplanations: (
    courseId: string,
    text: string,
    image?: string | null,
  ): Promise<ExplanationResult> =>
    invoke("cmd_find_explanations", { courseId, text, ...(image ? { image } : {}) }),
  importBilibili: async (
    courseId: string,
    url: string,
    maxHeight?: number,
    subLang?: string,
    // 本次导入的字幕 AI 纠错偏好；undefined = 跟随全局设置。
    subtitleAutocorrect?: boolean,
    // 小鹅通等防盗链站点：Cookie / Referer 与 HLS 解密用的 userId。
    headers?: RequestHeaders,
    userId?: string,
    // 下载进度回调（百分比、速度、合并、断流降档重试）。
    onEvent?: (event: UrlImportEvent) => void,
  ): Promise<Video> => {
    const args = {
      courseId,
      url,
      maxHeight,
      subLang,
      subtitleAutocorrect,
      ...(headers ? { headers } : {}),
      ...(userId ? { userId } : {}),
    };
    if (!onEvent) return invoke("cmd_import_bilibili", args);
    const requestId = crypto.randomUUID();
    // 先注册监听再 invoke，避免漏掉早到的事件。
    const unlisten = await listen<UrlImportEvent>(`url-import:${requestId}`, (evt) =>
      onEvent(evt.payload),
    );
    try {
      return await invoke<Video>("cmd_import_bilibili", { ...args, requestId });
    } finally {
      unlisten();
    }
  },
  probeBilibili: (
    url: string,
    headers?: RequestHeaders,
    userId?: string,
  ): Promise<ProbeResult> =>
    invoke("cmd_probe_bilibili", {
      url,
      ...(headers ? { headers } : {}),
      ...(userId ? { userId } : {}),
    }),
  /** 当前 cookies 是否仍是 B站登录态；null = 查询失败/没配 cookies，不能据此下结论。 */
  bilibiliLoginState: (): Promise<boolean | null> =>
    invoke("cmd_bilibili_login_state"),
  /** 在 B 站搜视频，最多 8 个。 */
  searchBilibili: (query: string): Promise<BilibiliHit[]> => invoke("cmd_search_bilibili", { query }),
  // 扁平枚举播放列表/合集（不下载正片），得到各集清单。
  probePlaylist: (url: string): Promise<PlaylistInfo> =>
    invoke("cmd_probe_playlist", { url }),
  /** 列出当前登录账号创建的收藏夹。 */
  listBilibiliFavorites: (): Promise<BilibiliFavoriteFolder[]> =>
    invoke("cmd_list_bilibili_favorites"),
  /** 完整分页读取指定收藏夹；支持逐页进度与取消。 */
  probeBilibiliFavorite: async (
    mediaId: string,
    onProgress?: (progress: BilibiliFavoriteProbeProgress) => void,
    signal?: AbortSignal,
  ): Promise<BilibiliFavoriteInfo> => {
    const requestId = crypto.randomUUID();
    let resolveResult!: (info: BilibiliFavoriteInfo) => void;
    let rejectResult!: (error: Error) => void;
    const result = new Promise<BilibiliFavoriteInfo>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    const unlisten = await listen<BilibiliFavoriteProbeEvent>(
      `bilibili-favorite-probe:${requestId}`,
      (event) => {
        const payload = event.payload;
        if (payload.type === "progress") onProgress?.(payload);
        else if (payload.type === "done") resolveResult(payload.info);
        else if (payload.type === "error") rejectResult(new Error(payload.message));
        else rejectResult(new Error("收藏夹读取已取消"));
      },
    );
    const cancel = () => {
      void invoke("cmd_cancel_bilibili_favorite_probe", { requestId }).catch(() => undefined);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      await invoke("cmd_start_bilibili_favorite_probe", { mediaId, requestId });
      // 若 AbortSignal 在启动命令注册任务前触发，再补发一次取消，避免漏取消。
      if (signal?.aborted) cancel();
      return await result;
    } finally {
      unlisten();
      signal?.removeEventListener("abort", cancel);
    }
  },
  setBilibiliCookies: (filePath: string): Promise<void> =>
    invoke("cmd_set_bilibili_cookies", { filePath }),
  hasBilibiliCookies: (): Promise<boolean> =>
    invoke("cmd_has_bilibili_cookies"),
  /** 申请一张 B 站登录二维码。 */
  bilibiliQrStart: (): Promise<BilibiliQrTicket> =>
    invoke("cmd_bilibili_qr_start"),
  /** 查一次扫码状态；返回 loggedIn 时后端已把登录凭证存成 cookies 文件。 */
  bilibiliQrPoll: (qrcodeKey: string): Promise<BilibiliQrState> =>
    invoke("cmd_bilibili_qr_poll", { qrcodeKey }),
};

/** 界面层长期数据（库里的 client_store 表）：按键存前端序列化好的文本。 */
export const clientStore = {
  load: (prefixes: string[]): Promise<[string, string][]> =>
    invoke("cmd_client_store_load", { prefixes }),
  /** 值为 null 表示删除该键；整批一个事务。 */
  put: (entries: [string, string | null][]): Promise<void> =>
    invoke("cmd_client_store_put", { entries }),
};

/** 设置 → 网络：代理。存了马上生效。 */
export const network = {
  get: (): Promise<ProxyView> => invoke("cmd_network_proxy_get"),
  /** password：不传 = 不动已存的，空串 = 删掉。 */
  save: (settings: ProxySettings, password?: string): Promise<ProxyView> =>
    invoke("cmd_network_proxy_save", { settings, password: password ?? null }),
  /** 用表单里（还没存）的设置试连境外网站、B 站和配过的大模型。 */
  test: (settings: ProxySettings, password?: string): Promise<ProxyProbe[]> =>
    invoke("cmd_network_proxy_test", { settings, password: password ?? null }),
};

/** 「跟着敲」：在本机跑代码块，和 Python 运行环境。下载进度见 `code-python:download` 事件。 */
export const code = {
  status: (): Promise<CodeRuntimeStatus> => invoke("cmd_code_runtime_status"),
  /** 马上返回；输出和结果经 `onRun` 送来，所以要先听再跑。还差环境或者包没下就不跑，返回差什么。 */
  run: (input: CodeRunInput): Promise<CodeMissing | null> => invoke("cmd_code_run", { input }),
  /** 这几段 Python 跑起来还差什么没下；都有了是 null。 */
  missing: (codes: string[]): Promise<CodeMissing | null> => invoke("cmd_code_missing", { codes }),
  stop: (runId: string): Promise<void> => invoke("cmd_code_stop", { runId }),
  onRun: (runId: string, onEvent: (event: CodeRunEvent) => void): Promise<() => void> =>
    listen<CodeRunEvent>(`code-run:${runId}`, (event) => onEvent(event.payload)),
  /** 下 Python 环境（装过就跳过）和点了名的几个包。 */
  downloadPython: (packages: string[]): Promise<void> => invoke("cmd_code_python_download", { packages }),
  /** `packagesOnly`：只删那几个包，Python 环境留着。 */
  removePython: (packagesOnly: boolean): Promise<void> => invoke("cmd_code_python_delete", { packagesOnly }),
  /** 这一讲认出来的代码；`spots` 是课件里有几处像代码。 */
  lecture: (videoId: string): Promise<LectureCode> => invoke("cmd_lecture_code", { videoId }),
  /** 认一遍，写好才换掉旧的。离开页面也接着认，认完才 resolve。 */
  scan: async (videoId: string, onProgress: (progress: CodeScanProgress) => void): Promise<CodeScanReport> => {
    const unlisten = await listen<CodeScanProgress>(`code-scan:${videoId}`, (event) => onProgress(event.payload));
    try {
      return await invoke<CodeScanReport>("cmd_scan_lecture_code", { videoId });
    } finally {
      unlisten();
    }
  },
  cancelScan: (videoId: string): Promise<void> => invoke("cmd_cancel_code_scan", { videoId }),
};

/** 设置 → 大模型里的「本机小模型」：下模型文件、测速、删文件。进度见 `local-llm:download` 事件。 */
export const localLlm = {
  status: (): Promise<LocalLlmStatus> => invoke("cmd_local_llm_status"),
  download: (id: string): Promise<void> => invoke("cmd_local_llm_download", { id }),
  remove: (id: string): Promise<void> => invoke("cmd_local_llm_delete", { id }),
  speedTest: (id: string): Promise<LocalLlmSpeed> => invoke("cmd_local_llm_speed_test", { id }),
};

/** 换成在线模型后，把本机小模型写的章节、摘要、脑图重写一遍。 */
export const localRewrite = {
  /** 没有要重写的、默认模型还是本机的、点过「不用」都是 null。 */
  offer: (): Promise<LocalRewriteOffer | null> => invoke("cmd_local_rewrite_offer"),
  /** courseId 传 null 就是所有课程。离开页面也接着跑，写完才 resolve。 */
  run: (courseId: string | null): Promise<LocalRewriteReport> =>
    invoke("cmd_rewrite_local_artifacts", { courseId }),
  cancel: (): Promise<void> => invoke("cmd_cancel_local_rewrite"),
  dismiss: (): Promise<void> => invoke("cmd_dismiss_local_rewrite"),
  onProgress: (onProgress: (progress: LocalRewriteProgress) => void): Promise<() => void> =>
    listen<LocalRewriteProgress>("local-rewrite:progress", (event) => onProgress(event.payload)),
};

/** 设置 → 语义检索（按意思找）。 */
export const semantic = {
  status: (): Promise<SemanticStatus> => invoke("cmd_semantic_status"),
  save: (config: {
    backend: SemanticBackend;
    localModel: string | null;
    cloudProfile: string | null;
    cloudModel: string | null;
  }): Promise<void> => invoke("cmd_semantic_save", config),
  /** 下载本地嵌入模型（进度见 `semantic-model:download` 事件）。 */
  downloadModel: (id: string): Promise<void> => invoke("cmd_semantic_download_model", { id }),
  deleteModel: (id: string): Promise<void> => invoke("cmd_semantic_delete_model", { id }),
  /** 用当前设置算一句话，确认接口通、模型名对。 */
  test: (): Promise<SemanticTest> => invoke("cmd_semantic_test"),
  rebuild: (): Promise<void> => invoke("cmd_semantic_rebuild"),
  /** 上一轮出错停下后，接着把没建的建完。 */
  resume: (): Promise<void> => invoke("cmd_semantic_resume"),
  /** 保存重排设置；模型名留空 = 不重排。 */
  saveRerank: (config: { profile: string | null; model: string | null }): Promise<void> =>
    invoke("cmd_semantic_save_rerank", config),
  /** 用当前重排设置给三句话排一次。 */
  testRerank: (): Promise<RerankTest> => invoke("cmd_semantic_test_rerank"),
};

/** 设置 → 多设备同步（网盘 / WebDAV）。密码传 null 表示沿用已保存的。 */
type RemoteSyncDraft = { url: string; folder: string; user: string; password: string | null };
export const remoteSync = {
  status: (): Promise<RemoteSyncStatus> => invoke("cmd_remote_sync_status"),
  /** 网盘上已有几台设备；文件夹没落进任何一个网盘时 `drives` 是能选的那些。 */
  test: (draft: RemoteSyncDraft): Promise<RemoteSyncTest> => invoke("cmd_remote_sync_test", draft),
  /** 这个地址最上层的文件夹：OpenList 上就是挂着的网盘。 */
  drives: (server: Omit<RemoteSyncDraft, "folder">): Promise<string[]> => invoke("cmd_remote_sync_drives", server),
  save: (draft: RemoteSyncDraft): Promise<void> => invoke("cmd_remote_sync_save", draft),
  setEnabled: (enabled: boolean): Promise<void> => invoke("cmd_remote_sync_set_enabled", { enabled }),
  now: (): Promise<RemoteSyncReport> => invoke("cmd_remote_sync_now"),
  nudge: (): Promise<void> => invoke("cmd_remote_sync_nudge"),
  setUploadMedia: (enabled: boolean): Promise<void> => invoke("cmd_remote_sync_set_upload_media", { enabled }),
  setUploadSlides: (enabled: boolean): Promise<void> => invoke("cmd_remote_sync_set_upload_slides", { enabled }),
  /** 开 / 关「同步大模型配置」（连同 API Key；没开端到端加密时后端会拒绝打开）。 */
  setLlm: (enabled: boolean): Promise<void> => invoke("cmd_remote_sync_set_llm", { enabled }),
  /** 网盘上这个视频的文件大小；还没传上去返回 null。 */
  mediaSize: (videoId: string): Promise<number | null> => invoke("cmd_remote_sync_media_size", { videoId }),
  /** 下载到本机，返回文件路径（进度见 `remote-sync:download` 事件）。 */
  downloadVideo: (videoId: string): Promise<string> => invoke("cmd_remote_sync_download_video", { videoId }),
  /** 移除网盘上的另一台设备：它的数据留着（折成一份底稿），只是不再列出。 */
  retireDevice: (deviceId: string): Promise<void> => invoke("cmd_remote_sync_retire_device", { deviceId }),
  /** 端到端加密的状态；还没保存网盘设置时为 null。会读一次网盘。 */
  e2eeStatus: (): Promise<RemoteSyncE2eeStatus | null> => invoke("cmd_remote_sync_e2ee_status"),
  /** 设同步密码、开启加密（开了不能关）。 */
  e2eeEnable: (passphrase: string): Promise<void> => invoke("cmd_remote_sync_e2ee_enable", { passphrase }),
  /** 在这台设备上输入别处设的同步密码。 */
  e2eeUnlock: (passphrase: string): Promise<void> => invoke("cmd_remote_sync_e2ee_unlock", { passphrase }),
  e2eeChange: (current: string, next: string): Promise<void> => invoke("cmd_remote_sync_e2ee_change", { current, next }),
};

export const lanShare = {
  status: (): Promise<LanShareStatus> => invoke("cmd_lan_share_status"),
  setEnabled: (enabled: boolean): Promise<LanShareStatus> => invoke("cmd_lan_share_set_enabled", { enabled }),
  /** 本机没有文件时，在局域网里找一台有的设备；找到了返回本机转发的播放地址，否则 null。 */
  streamUrl: (videoId: string): Promise<string | null> => invoke("cmd_lan_stream_url", { videoId }),
  /** 边看边传卡住时：最近一次转发出了什么问题（连不上、对方回了错误码、传到一半断了）；没有给 null。 */
  streamProblem: (videoId: string): Promise<string | null> => invoke("cmd_remote_stream_problem", { videoId }),
  /** 把这个视频整段下到本机（进度见 `lan-share:download` 事件）；返回更新后的视频条目。 */
  downloadVideo: (videoId: string): Promise<Video> => invoke("cmd_lan_download_video", { videoId }),
};

/** 从网盘（WebDAV）导入课程。「下载到本机」走下载队列（`downloads.enqueue`，地址就是网盘文件地址）。 */
export const webdavImport = {
  sources: (): Promise<WebDavSource[]> => invoke("cmd_webdav_sources"),
  saveSource: (source: {
    id: string | null;
    kind: "webdav" | "quark";
    name: string;
    url: string;
    user: string;
    password: string | null;
  }): Promise<WebDavSource> => invoke("cmd_webdav_source_save", source),
  deleteSource: (id: string): Promise<void> => invoke("cmd_webdav_source_delete", { id }),
  /** 测连接；返回根目录下有几项。编辑已保存的来源时带 id，密码留空就用存着的。 */
  testSource: (source: {
    id: string | null;
    kind: "webdav" | "quark";
    url: string;
    user: string;
    password: string | null;
  }): Promise<number> =>
    invoke("cmd_webdav_source_test", source),
  browse: (sourceId: string, path: string): Promise<WebDavEntry[]> => invoke("cmd_webdav_browse", { sourceId, path }),
  /** 「在线看」导入：只建视频条目，返回新建的视频 id。`folderId` 不给就放课程根目录。 */
  importStream: (
    courseId: string,
    items: { url: string; title: string }[],
    folderId?: string | null,
  ): Promise<string[]> => invoke("cmd_webdav_import_stream", { courseId, folderId, items }),
  /** 在线看的视频的播放地址（本机转发）；不是网盘视频或没有来源时为 null。 */
  streamUrl: (videoId: string): Promise<string | null> => invoke("cmd_webdav_stream_url", { videoId }),
  /** 在线看的视频下载到本机（进度见 `webdav-import:download` 事件）。 */
  downloadVideo: (videoId: string): Promise<Video> => invoke("cmd_webdav_download_video", { videoId }),
};
