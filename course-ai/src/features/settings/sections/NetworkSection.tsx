import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { Button } from "@/ui/button";
import { ErrorNote } from "@/ui/ErrorNote";
import { Switch } from "@/ui/switch";
import { TextSkeleton } from "@/ui/skeleton";
import { ipc, type ProxyMode, type ProxyProbe, type ProxySettings, type ProxyView } from "@/lib/ipc";
import { FIELD, Group, Row, SavedBadge, Segmented, StackRow } from "@/features/settings/primitives";
import { proxyHasUser } from "./proxyUrl";
import { useUnsavedGuard } from "../unsavedGuard";

const MODES: ProxyMode[] = ["system", "direct", "custom"];

/**
 * 设置 → 网络：代理。
 *
 * 跟随系统（默认）/ 不用代理 / 自定义。改完点「保存」马上生效；「试一下」用表单里还没存的设置
 * 连境外网站、B 站和配过的大模型，各写一行通不通、多快、走没走代理。
 */
export function NetworkSection() {
  const { t, i18n } = useTranslation();
  const [view, setView] = useState<ProxyView | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [form, setForm] = useState<ProxySettings | null>(null);
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const [testing, setTesting] = useState(false);
  const [probes, setProbes] = useState<ProxyProbe[] | null>(null);
  const [testError, setTestError] = useState<unknown>(null);

  useEffect(() => {
    let alive = true;
    ipc.network
      .get()
      .then((next) => {
        if (!alive) return;
        setView(next);
        setForm(next.settings);
      })
      .catch((error) => alive && setLoadError(error));
    return () => {
      alive = false;
    };
  }, []);

  const dirty = useMemo(
    () =>
      !!view &&
      !!form &&
      (JSON.stringify(form) !== JSON.stringify(view.settings) || password !== ""),
    [view, form, password],
  );
  // 填了代理（还有密码）没点保存就换分类，改的会悄悄丢：先问一句。
  const guard = useUnsavedGuard(dirty);

  if (loadError != null) {
    return (
      <Group header={t("settings.network.group")}>
        <ErrorNote className="m-4" error={loadError} />
      </Group>
    );
  }
  if (!view || !form) {
    return (
      <Group header={t("settings.network.group")}>
        <div className="px-4 py-4">
          <TextSkeleton lines={3} />
        </div>
      </Group>
    );
  }

  const update = (patch: Partial<ProxySettings>) => {
    setForm({ ...form, ...patch });
    setSaved(false);
    setProbes(null);
  };
  const needsPassword = form.mode === "custom" && proxyHasUser(form.url);

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const next = await ipc.network.save(form, password || undefined);
      setView(next);
      setForm(next.settings);
      setPassword("");
      setSaved(true);
      return true;
    } catch (error) {
      setSaveError(error);
      return false;
    } finally {
      setSaving(false);
    }
  };
  guard.current = {
    save,
    discard: () => {
      setForm(view.settings);
      setPassword("");
    },
  };

  const test = async () => {
    setTesting(true);
    setTestError(null);
    setProbes(null);
    try {
      setProbes(await ipc.network.test(form, password || undefined));
    } catch (error) {
      setTestError(error);
    } finally {
      setTesting(false);
    }
  };

  return (
    <Group header={t("settings.network.group")} hint={t("settings.network.groupHint")}>
      <Row
        label={t("settings.network.mode")}
        status={t(`settings.network.modeHints.${form.mode}`)}
        layout="inline"
      >
        <Segmented
          label={t("settings.network.mode")}
          options={MODES.map((key) => ({ key, label: t(`settings.network.modes.${key}`) }))}
          value={form.mode}
          onChange={(mode) => update({ mode })}
        />
      </Row>

      {form.mode === "custom" && (
        <>
          <StackRow label={t("settings.network.url")} hint={t("settings.network.urlHint")} htmlFor="proxy-url">
            <input
              id="proxy-url"
              className={`${FIELD} font-[family-name:var(--font-mono)]`}
              value={form.url}
              placeholder="http://127.0.0.1:7890"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              onChange={(event) => update({ url: event.target.value })}
            />
          </StackRow>
          {needsPassword && (
            <StackRow label={t("settings.network.password")} htmlFor="proxy-password">
              <input
                id="proxy-password"
                type="password"
                className={FIELD}
                value={password}
                autoComplete="off"
                placeholder={
                  view.hasPassword ? t("settings.network.passwordSaved") : t("settings.network.passwordEmpty")
                }
                onChange={(event) => {
                  setPassword(event.target.value);
                  setSaved(false);
                }}
              />
            </StackRow>
          )}
          <Row
            label={t("settings.network.domestic")}
            hint={t("settings.network.domesticHint", {
              list: view.domestic.join(i18n.language.startsWith("zh") ? "、" : ", "),
            })}
            htmlFor="proxy-domestic"
            layout="inline"
          >
            <Switch
              id="proxy-domestic"
              aria-label={t("settings.network.domestic")}
              checked={form.domesticDirect}
              onCheckedChange={(domesticDirect) => update({ domesticDirect })}
            />
          </Row>
          <StackRow label={t("settings.network.bypass")} hint={t("settings.network.bypassHint")} htmlFor="proxy-bypass">
            <input
              id="proxy-bypass"
              className={FIELD}
              value={form.bypass}
              placeholder={t("settings.network.bypassPlaceholder")}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              onChange={(event) => update({ bypass: event.target.value })}
            />
          </StackRow>
        </>
      )}

      <StackRow>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="primary" disabled={!dirty || saving} onClick={() => void save()}>
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {t("settings.network.save")}
          </Button>
          <Button size="sm" variant="outline" disabled={testing} onClick={() => void test()}>
            {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {testing ? t("settings.network.testing") : t("settings.network.test")}
          </Button>
          {saved && !dirty && <SavedBadge text={t("settings.network.saved")} />}
        </div>
        {saveError != null && <ErrorNote className="mt-3" error={saveError} />}
        {testError != null && <ErrorNote className="mt-3" error={testError} />}
        {probes && <ProbeList probes={probes} mode={form.mode} />}
      </StackRow>
    </Group>
  );
}

/** 试连结果：每个地址一行，左边是哪儿、右边通不通。 */
function ProbeList({ probes, mode }: { probes: ProxyProbe[]; mode: ProxyMode }) {
  const { t } = useTranslation();
  return (
    <ul className="ca-proxy-probes mt-3" aria-label={t("settings.network.results")}>
      {probes.map((probe) => {
        const name = probe.target === "llm" ? probe.name : t(`settings.network.targets.${probe.target}`);
        // 跟随系统时走没走代理由系统定，看不出来，就不写。
        const route =
          mode === "system" ? null : probe.direct ? t("settings.network.route.direct") : t("settings.network.route.proxy");
        return (
          <li key={`${probe.target}:${probe.host}`}>
            <span className="min-w-0 flex-1 truncate">
              <span className="text-[var(--text-strong)]">{name}</span>
              <span className="ca-proxy-host">{probe.host}</span>
            </span>
            {route && <span className="ca-proxy-route">{route}</span>}
            {probe.ok ? (
              <span className="ca-proxy-ok">{t("settings.network.ms", { ms: probe.ms ?? 0 })}</span>
            ) : (
              <span className="ca-proxy-fail" title={probe.detail ?? undefined}>
                {t(`settings.network.failure.${probe.failure ?? "other"}`)}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
