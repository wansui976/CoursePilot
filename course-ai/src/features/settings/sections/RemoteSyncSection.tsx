import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { Laptop, Loader2, RefreshCw, Smartphone, Zap } from "lucide-react";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { Switch } from "@/ui/switch";
import { ipc, type RemoteSyncMediaState, type RemoteSyncRunState, type RemoteSyncStatus, type UploadKind } from "@/lib/ipc";
import { queries } from "@/lib/queries";
import { formatRelativeTime } from "@/lib/time";
import { isMobile } from "@/lib/platform";
import {
  FIELD,
  Group,
  GroupError,
  GroupLoading,
  Row,
  SavedBadge,
  Select,
  StackRow,
} from "@/features/settings/primitives";
import { LanShareGroup } from "./LanShareGroup";
import { RemoteSyncE2eeGroup } from "./RemoteSyncE2eeGroup";
import { SyncDrivePicker } from "./SyncDrivePicker";
import { canPlaceSilently, driveOf, openListUrl, placeFolder } from "./syncDrive";
import { useUnsavedGuard } from "../unsavedGuard";
import { displayTitle } from "@/lib/videoTitle";

/** 常见的 WebDAV 服务。选了就把地址填好；自定义时自己填。 */
const PROVIDERS = [
  { key: "jianguoyun", url: "https://dav.jianguoyun.com/dav/" },
  { key: "nextcloud", url: "" },
  { key: "openlist", url: "" },
  { key: "custom", url: "" },
] as const;
type ProviderKey = (typeof PROVIDERS)[number]["key"];

function providerOf(url: string): ProviderKey {
  if (url.includes("jianguoyun.com")) return "jianguoyun";
  if (url.includes("/remote.php/")) return "nextcloud";
  if (/:5244(\/|$)|openlist|alist/i.test(url)) return "openlist";
  return "custom";
}

const PLACEHOLDERS: Partial<Record<ProviderKey, string>> = {
  nextcloud: "settings.remoteSync.nextcloudPlaceholder",
  openlist: "settings.remoteSync.openlistPlaceholder",
};

const MOBILE = new Set(["android", "ios"]);

type Draft = Parameters<typeof ipc.remoteSync.test>[0];

/**
 * 试连一次。文件夹没落进任何一个网盘、而能选的又只有一个时不用问，放进去再试
 * （网盘挂在下一层时要试两回，所以最多三回）。
 */
async function connect(draft: Draft): Promise<{ draft: Draft; devices: number; drives: string[] }> {
  let current = draft;
  let only: string[] = [];
  for (let round = 0; ; round += 1) {
    const { devices, drives } = await ipc.remoteSync.test(current);
    if (drives.length === 0) return { draft: current, devices, drives: only };
    if (drives.length > 1 || round === 2 || !canPlaceSilently(current.folder, drives[0])) {
      return { draft: current, devices, drives };
    }
    current = { ...current, folder: placeFolder(current.folder, drives, drives[0]) };
    only = drives;
  }
}

/**
 * 设置 → 多设备同步：用自己的 WebDAV 网盘（坚果云、Nextcloud、群晖……）在电脑和手机之间
 * 同步进度、笔记、复习卡。连接设置保存后测一下，再打开开关；之后后台每几分钟同步一轮，
 * 应用回到前台时也会同步。
 */
export function RemoteSyncSection() {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<RemoteSyncStatus | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [provider, setProvider] = useState<ProviderKey>("jianguoyun");
  const [url, setUrl] = useState("");
  const [folder, setFolder] = useState("");
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  // 这个地址下面能选的网盘（null = 还没列过）。地址、账号、密码一改就作废。
  const [drives, setDrives] = useState<string[] | null>(null);
  const [busy, setBusy] = useState<"test" | "drives" | "save" | "toggle" | "sync" | "retire" | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [testResult, setTestResult] = useState<number | null>(null);
  const [saved, setSaved] = useState(false);
  // 打开时（或上次保存后）表单里的样子：和它比才知道用户改没改，新装时预填的网址不算改动。
  const [baseline, setBaseline] = useState<{ url: string; folder: string; user: string } | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await ipc.remoteSync.status();
      setStatus(next);
      // 主界面的「同步」按钮读的是这一份：在这里开关了同步，它马上跟着出现、收起。
      queryClient.setQueryData(queries.remoteSyncStatus().queryKey, next);
      setLoadError(null);
      return next;
    } catch (error) {
      setLoadError(error);
      return null;
    }
  }, [queryClient]);

  // 第一次读出状态时把表单填上；没读出来点「重试」走的也是这里。
  const load = useCallback(async () => {
    const next = await refresh();
    if (!next) return;
    setBaseline({ url: next.url || PROVIDERS[0].url, folder: next.folder, user: next.user });
    setUrl(next.url || PROVIDERS[0].url);
    setProvider(next.url ? providerOf(next.url) : "jianguoyun");
    setFolder(next.folder);
    setUser(next.user);
  }, [refresh]);
  useEffect(() => {
    void load();
  }, [load]);

  // 后台每同步一轮都会发状态：开着设置页时实时更新「上次同步」「正在同步」。
  useEffect(() => {
    const unlisten = listen<RemoteSyncRunState>("remote-sync:status", (event) => {
      setStatus((current) => (current ? { ...current, state: event.payload } : current));
      if (!event.payload.running) void refresh();
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [refresh]);

  // 视频和课件图的上传进度：每传完一块发一次。
  useEffect(() => {
    const unlisten = listen<RemoteSyncMediaState>("remote-sync:media", (event) => {
      setStatus((current) => (current ? { ...current, media: event.payload } : current));
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  // 填了网盘地址、账号、密码没点保存就换分类，改的会悄悄丢：先问一句。
  const guardDirty =
    !!baseline &&
    (url.trim() !== baseline.url.trim() ||
      folder.trim() !== baseline.folder.trim() ||
      user.trim() !== baseline.user.trim() ||
      password !== "");
  const guard = useUnsavedGuard(guardDirty);

  if (!status) {
    return (
      <Group header={t("settings.remoteSync.connectionGroup")}>
        {loadError ? <GroupError error={loadError} onRetry={() => void load()} /> : <GroupLoading />}
      </Group>
    );
  }

  const openList = provider === "openlist";
  const draft: Draft = {
    url: openList ? openListUrl(url) : url.trim(),
    folder: folder.trim(),
    user: user.trim(),
    password: password || null,
  };
  const drive = drives && driveOf(folder, drives);
  const dirty =
    draft.url !== status.url || draft.folder !== status.folder || draft.user !== status.user || Boolean(password);
  const complete = Boolean(draft.url && draft.user && (password || status.hasPassword));
  const configured = Boolean(status.url && status.user && status.hasPassword);

  async function act<T>(kind: NonNullable<typeof busy>, run: () => Promise<T>): Promise<T | undefined> {
    setBusy(kind);
    setActionError(null);
    try {
      return await run();
    } catch (error) {
      setActionError(error);
      return undefined;
    } finally {
      setBusy(null);
    }
  }

  /** 换了服务器或账号：上次试连的结果、列出来的网盘都不算数了。 */
  function forgetServer() {
    setTestResult(null);
    setDrives(null);
  }

  /** 试连之后表单里该是什么样：补全的地址、自动放进去的文件夹、能选的网盘。返回能不能用。 */
  function settle(result: Awaited<ReturnType<typeof connect>>) {
    setUrl(result.draft.url);
    setFolder(result.draft.folder);
    if (result.drives.length > 0) setDrives(result.drives);
    return result.drives.length === 0 || driveOf(result.draft.folder, result.drives) !== null;
  }

  async function test() {
    setTestResult(null);
    const result = await act("test", () => connect(draft));
    if (result && settle(result)) setTestResult(result.devices);
  }

  async function listDrives() {
    setTestResult(null);
    const { url: address, user: account, password: secret } = draft;
    const found = await act("drives", () => ipc.remoteSync.drives({ url: address, user: account, password: secret }));
    if (!found) return;
    setUrl(address);
    setDrives(found);
  }

  async function save() {
    setSaved(false);
    const kept = await act("save", async () => {
      let next = draft;
      if (openList) {
        // 没选网盘就存下来，要等开了同步才报错：先看一眼。连不上（OpenList 没开着）照样能存。
        const result = await connect(draft).catch(() => null);
        if (result) {
          if (!settle(result)) return null;
          next = result.draft;
        }
      }
      await ipc.remoteSync.save(next);
      return next;
    });
    if (!kept) return false;
    setUrl(kept.url);
    setPassword("");
    setSaved(true);
    setBaseline({ url: kept.url, folder: kept.folder, user: kept.user });
    await refresh();
    return true;
  }
  guard.current = {
    save,
    discard: () => {
      if (!baseline) return;
      setUrl(baseline.url);
      setProvider(providerOf(baseline.url));
      setFolder(baseline.folder);
      setUser(baseline.user);
      setPassword("");
      forgetServer();
    },
  };

  async function toggle(enabled: boolean) {
    await act("toggle", () => ipc.remoteSync.setEnabled(enabled));
    await refresh();
  }

  async function syncNow() {
    await act("sync", () => ipc.remoteSync.now());
    await refresh();
  }

  async function retire(device: RemoteSyncStatus["devices"][number], name: string) {
    const ok = await confirmDialog(t("settings.remoteSync.retireConfirm", { name }), {
      title: t("settings.remoteSync.retireTitle"),
      kind: "warning",
      okLabel: t("settings.remoteSync.retire"),
      cancelLabel: t("common.cancel"),
    });
    if (!ok) return;
    await act("retire", () => ipc.remoteSync.retireDevice(device.deviceId));
    await refresh();
  }

  function changeProvider(next: ProviderKey) {
    setProvider(next);
    forgetServer();
    const preset = PROVIDERS.find((one) => one.key === next);
    if (preset?.url) setUrl(preset.url);
    // OpenList 挂在自己的域名上时地址认不出来：从「其它」换过来不清掉。
    else if (providerOf(url) !== next && !(next === "openlist" && providerOf(url) === "custom")) setUrl("");
  }

  const placeholder = PLACEHOLDERS[provider];
  const run = status.state;
  const lastSync = run.lastSuccessAt ? formatRelativeTime(run.lastSuccessAt, Date.now(), i18n.language) : null;

  return (
    <>
      <Group header={t("settings.remoteSync.connectionGroup")} hint={t("settings.remoteSync.connectionHint")}>
        <Row label={t("settings.remoteSync.provider")} htmlFor="remote-sync-provider">
          <div className="w-full sm:w-56">
            <Select
              id="remote-sync-provider"
              value={provider}
              onChange={(event) => changeProvider(event.target.value as ProviderKey)}
            >
              {PROVIDERS.map((one) => (
                <option key={one.key} value={one.key}>
                  {t(`settings.remoteSync.providers.${one.key}`)}
                </option>
              ))}
            </Select>
          </div>
        </Row>
        <StackRow label={t("settings.remoteSync.url")} hint={t(`settings.remoteSync.urlHint.${provider}`)} htmlFor="remote-sync-url">
          <input
            id="remote-sync-url"
            className={FIELD}
            value={url}
            placeholder={placeholder ? t(placeholder) : "https://"}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            onChange={(event) => {
              setUrl(event.target.value);
              forgetServer();
            }}
          />
        </StackRow>
        <StackRow label={t("settings.remoteSync.user")} htmlFor="remote-sync-user">
          <input
            id="remote-sync-user"
            className={FIELD}
            value={user}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="username"
            onChange={(event) => {
              setUser(event.target.value);
              forgetServer();
            }}
          />
        </StackRow>
        <StackRow
          label={t("settings.remoteSync.password")}
          hint={provider === "jianguoyun" ? t("settings.remoteSync.passwordHintJianguoyun") : undefined}
          htmlFor="remote-sync-password"
        >
          <input
            id="remote-sync-password"
            className={FIELD}
            type="password"
            value={password}
            autoComplete="current-password"
            placeholder={status.hasPassword ? t("settings.remoteSync.passwordKept") : ""}
            onChange={(event) => {
              setPassword(event.target.value);
              forgetServer();
            }}
          />
        </StackRow>
        {(openList || (drives != null && drives.length > 0)) && (
          <SyncDrivePicker
            openList={openList}
            drives={drives}
            current={drive}
            loading={busy === "drives"}
            disabled={!complete || busy != null}
            onPick={(next) => {
              setFolder(placeFolder(folder, drives ?? [], next));
              setTestResult(null);
              setSaved(false);
            }}
            onList={() => void listDrives()}
          />
        )}
        <StackRow label={t("settings.remoteSync.folder")} hint={t("settings.remoteSync.folderHint")} htmlFor="remote-sync-folder">
          <input
            id="remote-sync-folder"
            className={FIELD}
            value={folder}
            placeholder="CoursePilot"
            spellCheck={false}
            onChange={(event) => setFolder(event.target.value)}
          />
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button size="sm" variant="primary" disabled={!complete || !dirty || busy != null} onClick={() => void save()}>
              {busy === "save" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {t("settings.remoteSync.save")}
            </Button>
            <Button size="sm" variant="outline" disabled={!complete || busy != null} onClick={() => void test()}>
              {busy === "test" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}
              {t("settings.remoteSync.test")}
            </Button>
            {saved && !dirty && <SavedBadge text={t("settings.remoteSync.saved")} />}
            {testResult !== null && <SavedBadge text={t("settings.remoteSync.testOk", { count: testResult })} />}
          </div>
        </StackRow>
        {actionError != null && <ErrorNote className="mx-4 mb-3" error={actionError} />}
      </Group>

      {/* 先设好密码再打开同步，一份明文都不会传上去；每同步完一轮重读（旧明文重写完、别处开了加密）。 */}
      {configured && <RemoteSyncE2eeGroup round={`${status.url}|${run.lastSuccessAt ?? ""}|${run.lastError ?? ""}`} onChange={() => void refresh()} />}

      <Group header={t("settings.remoteSync.syncGroup")} hint={t("settings.remoteSync.syncHint")}>
        <Row
          label={t("settings.remoteSync.enable")}
          htmlFor="remote-sync-enabled"
          status={!configured ? t("settings.remoteSync.needConfig") : undefined}
          layout="inline"
        >
          <Switch
            id="remote-sync-enabled"
            checked={status.enabled}
            aria-label={t("settings.remoteSync.enable")}
            onCheckedChange={(next) => {
              if (!configured || busy != null) return;
              void toggle(next);
            }}
          />
        </Row>
        {status.enabled && (
          <Row
            label={t("settings.remoteSync.lastSync")}
            layout="inline"
            status={
              run.running || busy === "sync"
                ? t("settings.remoteSync.syncing")
                : status.pending > 0
                  ? t("settings.remoteSync.pending", { count: status.pending })
                  : undefined
            }
          >
            <div className="flex items-center gap-3">
              <span className="ca-t-sm text-[var(--text-normal)]">{lastSync ?? t("settings.remoteSync.never")}</span>
              <Button size="sm" variant="outline" disabled={busy != null || run.running} onClick={() => void syncNow()}>
                {run.running || busy === "sync" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                {t("settings.remoteSync.syncNow")}
              </Button>
            </div>
          </Row>
        )}
        {status.enabled && run.lastError && !run.running && (
          <ErrorNote className="mx-4 mb-3" error={run.lastError} onRetry={() => void syncNow()} />
        )}
        {status.enabled && (
          <Row
            label={t("settings.remoteSync.syncLlm")}
            hint={t("settings.remoteSync.syncLlmHint")}
            htmlFor="remote-sync-llm"
            layout="inline"
            status={status.encrypted ? undefined : t("settings.remoteSync.syncLlmNeedsE2ee")}
          >
            <Switch
              id="remote-sync-llm"
              checked={status.syncLlm}
              // 没有密钥时开不了；已经开着的（换了设备恢复备份）照样能关。
              disabled={!status.encrypted && !status.syncLlm}
              aria-label={t("settings.remoteSync.syncLlm")}
              onCheckedChange={(next) => void act("toggle", () => ipc.remoteSync.setLlm(next)).then(refresh)}
            />
          </Row>
        )}
        {status.enabled && (
          <Row
            label={t("settings.remoteSync.uploadSlides")}
            hint={t("settings.remoteSync.uploadSlidesHint")}
            htmlFor="remote-sync-upload-slides"
            layout="inline"
            status={status.uploadSlides ? <UploadStatus media={status.media} kind="slides" /> : undefined}
          >
            <Switch
              id="remote-sync-upload-slides"
              checked={status.uploadSlides}
              aria-label={t("settings.remoteSync.uploadSlides")}
              onCheckedChange={(next) => void act("toggle", () => ipc.remoteSync.setUploadSlides(next)).then(refresh)}
            />
          </Row>
        )}
        {status.enabled && (
          <Row
            label={t("settings.remoteSync.uploadMedia")}
            hint={t("settings.remoteSync.uploadMediaHint")}
            htmlFor="remote-sync-upload-media"
            layout="inline"
            status={status.uploadMedia ? <UploadStatus media={status.media} kind="video" /> : undefined}
          >
            <Switch
              id="remote-sync-upload-media"
              checked={status.uploadMedia}
              aria-label={t("settings.remoteSync.uploadMedia")}
              onCheckedChange={(next) => void act("toggle", () => ipc.remoteSync.setUploadMedia(next)).then(refresh)}
            />
          </Row>
        )}
        {status.enabled && (status.uploadMedia || status.uploadSlides) && status.media.lastError && !status.media.uploading && (
          <ErrorNote className="mx-4 mb-3" error={status.media.lastError} />
        )}
      </Group>

      {status.enabled && <LanShareGroup />}

      <Group header={t("settings.remoteSync.devicesGroup")}>
        <DeviceRow
          name={status.deviceName}
          mobile={isMobile()}
          status={t("settings.remoteSync.thisDevice")}
        />
        {status.devices.length === 0 ? (
          <StackRow>
            <p className="ca-t-xs leading-relaxed text-[var(--text-muted)]">{t("settings.remoteSync.noDevices")}</p>
          </StackRow>
        ) : (
          status.devices.map((device) => {
            const name = device.name ?? device.deviceId.slice(0, 8);
            return (
              <DeviceRow
                key={device.deviceId}
                name={name}
                mobile={MOBILE.has(device.platform ?? "")}
                status={t("settings.remoteSync.seen", { time: formatRelativeTime(device.seenAt, Date.now(), i18n.language) })}
                action={
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-[var(--text-muted)] hover:text-[var(--status-err)]"
                    disabled={busy != null}
                    aria-label={t("settings.remoteSync.retireLabel", { name })}
                    onClick={() => void retire(device, name)}
                  >
                    {busy === "retire" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    {t("settings.remoteSync.retire")}
                  </Button>
                }
              />
            );
          })
        )}
      </Group>
    </>
  );
}

const uploadPercent = (uploading: { sent: number; total: number }) =>
  uploading.total > 0 ? Math.floor((uploading.sent / uploading.total) * 100) : 0;

/** 上传开关底下那行：正在传的是这一种就画进度，否则说一句「传过的不会重传」。 */
function UploadStatus({ media, kind }: { media: RemoteSyncMediaState; kind: UploadKind }) {
  const { t } = useTranslation();
  const uploading = media.uploading?.kind === kind ? media.uploading : null;
  if (!uploading) return t(kind === "slides" ? "settings.remoteSync.uploadSlidesIdle" : "settings.remoteSync.uploadIdle");
  const percent = uploadPercent(uploading);
  return (
    <UploadProgress
      label={t("settings.remoteSync.uploading", { title: displayTitle(uploading.title), percent })}
      percent={percent}
    />
  );
}

/** 上传进度：一行字 + 一条细进度条（字说传的是哪一讲，条一眼看出走到哪了）。 */
function UploadProgress({ label, percent }: { label: string; percent: number }) {
  return (
    <span className="block">
      <span className="block truncate">{label}</span>
      <span
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="mt-1.5 block h-1 w-full max-w-xs overflow-hidden rounded-full bg-[var(--border-subtle)]"
      >
        <span className="ca-fill-ink block h-full rounded-full transition-[width] duration-500 motion-reduce:transition-none" style={{ width: `${percent}%` }} />
      </span>
    </span>
  );
}

/** 设备列表的一行：左边是设备类型的图标，中间名字和状态，右边是操作（别的设备才有「移除」）。 */
function DeviceRow({
  name,
  mobile,
  status,
  action,
}: {
  name: string;
  mobile: boolean;
  status: string;
  action?: ReactNode;
}) {
  const Icon = mobile ? Smartphone : Laptop;
  return (
    <div className="flex min-h-[44px] items-center gap-3 px-4 py-3">
      <span className="flex h-9 w-9 flex-none items-center justify-center rounded-lg bg-[var(--surface-card-hover)] text-[var(--text-muted)]">
        <Icon className="h-4 w-4" aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium tracking-[-0.01em] text-[var(--text-strong)]">{name}</p>
        <p className="mt-0.5 truncate text-xs text-[var(--text-muted)]">{status}</p>
      </div>
      {action}
    </div>
  );
}
