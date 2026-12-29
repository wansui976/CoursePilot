import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ipc, type AiUsageRow, type AiUsageSummary, type BalanceVendor, type ProviderBalance } from "@/lib/ipc";
import {
  FIELD,
  Group,
  GroupError,
  GroupLoading,
  HintButton,
  Segmented,
} from "@/features/settings/primitives";
import { GhostSelect } from "@/ui/select";
import { currencyFor, formatCost, formatCredits, formatTokens, fromUsd, toUsd, USD_TO_CNY } from "@/lib/aiUsageFormat";
import { isImeComposing } from "@/lib/ime";
import { humanizeError } from "@/lib/errors";

// 预算按美元存（后端拿它和按美元记的花费比）；中文界面里按人民币填、显示。
const BUDGET_KEY = "ai_monthly_budget_usd";

const CURRENCY_SIGN: Record<string, string> = { CNY: "¥", USD: "$" };
/** 服务商余额：接口给的是什么币种就照写，不换算。 */
const balanceMoney = (currency: string, amount: string) =>
  CURRENCY_SIGN[currency] ? `${CURRENCY_SIGN[currency]}${amount}` : `${amount} ${currency}`;

/** 服务商名是品牌名，中英文界面写法一样。 */
const VENDOR_NAME: Record<BalanceVendor, string> = {
  deepseek: "DeepSeek",
  moonshot: "Kimi",
  siliconflow: "SiliconFlow",
  openrouter: "OpenRouter",
  workbuddy: "WorkBuddy",
};

/**
 * 设置 → 大模型 下面的「用量」：上面一个本月花费的大数（有预算时带进度条）和各家余额，
 * 下面一张按用途 / 课程 / 模型切换的表（token 明细在悬停提示里）。
 * 花费是后端按参考价估算的（命中缓存的输入按缓存价），不是账单。
 */
export function AiUsageSection() {
  const { t, i18n } = useTranslation();
  const [days, setDays] = useState(30);
  const [breakdown, setBreakdown] = useState<"label" | "course" | "model">("label");
  // 设置页的其他分组都直接调 IPC、不走查询缓存（设置面板不在 QueryClientProvider 下也能用），这里一样。
  const [data, setData] = useState<AiUsageSummary | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(async () => {
    try {
      setData(await ipc.aiUsage.summary(days));
      setError(null);
    } catch (err) {
      setError(err);
    }
  }, [days]);
  useEffect(() => {
    void load();
  }, [load]);
  const refetch = load;
  // 各家服务商的余额：模型配置里没有直连官方的账号时是空列表，这几行就不显示。
  // 某一家查失败写在那一行上；整个命令失败（读不了配置）也不挡别的。
  const [balances, setBalances] = useState<ProviderBalance[]>([]);
  const [balanceError, setBalanceError] = useState("");
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const value = await ipc.aiUsage.providerBalances();
        if (alive) setBalances(value);
      } catch (err) {
        if (alive) setBalanceError(humanizeError(err));
      }
    })();
    return () => {
      alive = false;
    };
  }, []);
  const currency = currencyFor(i18n.language);
  const money = (usd: number) => formatCost(usd, i18n.language);
  /** 存着的美元预算 → 输入框里的数（界面货币，最多两位小数）。 */
  const budgetText = useCallback(
    (usd: string) => (usd === "" ? "" : String(Number(fromUsd(Number(usd), currency).toFixed(2)))),
    [currency],
  );
  const [budget, setBudget] = useState("");
  const [savedBudget, setSavedBudget] = useState("");
  const savedBudgetRef = useRef("");
  useEffect(() => {
    let alive = true;
    void ipc.settings
      .get(BUDGET_KEY)
      .then((value) => {
        if (!alive) return;
        savedBudgetRef.current = value ?? "";
        setSavedBudget(value ?? "");
        setBudget(budgetText(value ?? ""));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
    // 只在打开时读一次；换货币由下面那个 effect 管。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 切了界面语言（换了货币）：输入框按新货币重写。只跟着货币走，不跟着保存走——
  // 保存后再改写会盖掉用户刚刚又敲进去的数。
  useEffect(() => setBudget(budgetText(savedBudgetRef.current)), [budgetText]);

  async function saveBudget() {
    const trimmed = budget.trim();
    const parsed = Number(trimmed);
    const valid = trimmed !== "" && Number.isFinite(parsed) && parsed > 0;
    // 折回美元时去掉浮点尾巴（66.6 元 → 10，不是 9.999999999999998）。
    const next = valid ? String(Number(toUsd(parsed, currency).toFixed(6))) : "";
    if (!valid) setBudget("");
    if (budgetText(next) === budgetText(savedBudget)) return;
    await ipc.settings.set(BUDGET_KEY, next);
    savedBudgetRef.current = next;
    setSavedBudget(next);
    await load();
  }

  const tokens = (row: AiUsageRow) => {
    const base = t("aiUsage.tokens", {
      input: formatTokens(row.promptTokens, i18n.language),
      output: formatTokens(row.completionTokens, i18n.language),
    });
    return row.promptTokens > 0 && row.cachedTokens > 0
      ? `${base} · ${t("aiUsage.cachedShare", { percent: Math.round((row.cachedTokens / row.promptTokens) * 100) })}`
      : base;
  };
  const labelName = (key: string) => t(`aiUsage.labels.${key}`, { defaultValue: key });

  const budgetValue = data?.budgetUsd ?? null;
  const monthCost = data?.monthCostUsd ?? 0;
  const ratio = budgetValue ? Math.min(1, monthCost / budgetValue) : 0;
  const rows: AiUsageRow[] = data
    ? breakdown === "course"
      ? data.byCourse
      : breakdown === "model"
        ? data.byModel
        : data.byLabel
    : [];
  const shownRows = rows.slice(0, 8);
  const maxCost = Math.max(0, ...shownRows.map((row) => row.costUsd));
  const rowName = (row: AiUsageRow) =>
    breakdown === "course"
      ? (row.name ?? t("aiUsage.noCourse"))
      : breakdown === "model"
        ? row.key
        : labelName(row.key);

  return (
    <Group
      header={t("aiUsage.title")}
      hint={t("aiUsage.footnote", { rate: USD_TO_CNY })}
      aside={
        <GhostSelect
          aria-label={t("aiUsage.range")}
          value={String(days)}
          onChange={(value) => setDays(Number(value))}
          options={[
            { value: "30", label: t("aiUsage.days30") },
            { value: "90", label: t("aiUsage.days90") },
            { value: "365", label: t("aiUsage.days365") },
          ]}
        />
      }
    >
      {error != null && <GroupError error={error} onRetry={() => void refetch()} />}
      {/* 还没读出来：不先写「¥0.00」，看着像这个月一分没花。 */}
      {error == null && !data && <GroupLoading />}
      {data && (
        <>
          <div className="flex flex-wrap items-start gap-x-8 gap-y-4 px-4 py-4">
            <div className="min-w-[12rem] flex-1">
              <p className="ca-t-xs text-[var(--text-muted)]">{t("aiUsage.month")}</p>
              <p className="mt-1 flex items-baseline gap-1.5">
                <span className="font-[family-name:var(--font-display)] text-[length:var(--fs-stat)] leading-none tabular-nums text-[var(--text-strong)]">
                  {money(monthCost)}
                </span>
                {budgetValue != null && (
                  <span className="text-sm tabular-nums text-[var(--text-muted)]">
                    {t("aiUsage.ofBudget", { budget: money(budgetValue) })}
                  </span>
                )}
              </p>
              {budgetValue != null && (
                <div
                  role="progressbar"
                  aria-label={t("aiUsage.month")}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(ratio * 100)}
                  className="mt-3 h-1 w-full max-w-[240px] overflow-hidden rounded-full bg-[var(--surface-card-active)]"
                >
                  <div
                    className={`h-full rounded-full ${ratio >= 1 ? "bg-[var(--status-err)]" : "bg-[var(--text-strong)]"}`}
                    style={{ width: `${ratio * 100}%` }}
                  />
                </div>
              )}
            </div>
            {(balances.length > 0 || balanceError) && (
              <dl
                aria-label={t("aiUsage.balanceGroup")}
                className="grid grid-cols-[auto_auto] items-baseline gap-x-5 gap-y-1.5 text-sm"
              >
                {balances.map((balance) => {
                  const vendor = VENDOR_NAME[balance.vendor];
                  // WorkBuddy 给的是积分不是钱，「用完了」另写。
                  const credits = balance.vendor === "workbuddy";
                  const amount = (currency: string, value: string) =>
                    currency === "credits" && Number.isFinite(Number(value))
                      ? t("aiUsage.creditsAmount", { amount: formatCredits(Number(value), i18n.language) })
                      : balanceMoney(currency, value);
                  // 同一家配了几个账号：后面写是哪个模型配置的，好分辨。
                  const several = balances.filter((other) => other.vendor === balance.vendor).length > 1;
                  const granted = balance.balances
                    .filter((info) => Number(info.granted) > 0)
                    .map((info) => t("aiUsage.balanceGranted", { amount: amount(info.currency, info.granted ?? "0") }))
                    .join(" · ");
                  return (
                    <Fragment key={`${balance.vendor}:${balance.profileName}`}>
                      <dt className="text-[var(--text-muted)]">
                        {several ? t("aiUsage.vendorOf", { vendor, profile: balance.profileName }) : vendor}
                      </dt>
                      <dd
                        title={granted || undefined}
                        className={`text-right tabular-nums ${
                          balance.error || !balance.isAvailable ? "text-[var(--status-err)]" : "text-[var(--text-strong)]"
                        }`}
                      >
                        {balance.error
                          ? balance.error
                          : !balance.isAvailable
                            ? t(credits ? "aiUsage.creditsUsedUp" : "aiUsage.balanceUnavailable")
                            : balance.balances.length > 0
                              ? balance.balances.map((info) => amount(info.currency, info.total)).join(" · ")
                              : "—"}
                      </dd>
                    </Fragment>
                  );
                })}
                {balanceError && (
                  <>
                    <dt className="text-[var(--text-muted)]">{t("aiUsage.balanceGroup")}</dt>
                    <dd className="text-right text-[var(--status-err)]">{balanceError}</dd>
                  </>
                )}
              </dl>
            )}
          </div>
          <div className="px-4 py-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <Segmented
                label={t("aiUsage.breakdown")}
                value={breakdown}
                onChange={setBreakdown}
                options={[
                  { key: "label", label: t("aiUsage.byLabel") },
                  { key: "course", label: t("aiUsage.byCourse") },
                  { key: "model", label: t("aiUsage.byModel") },
                ]}
              />
              <div className="ml-auto flex items-center gap-1.5">
                <label htmlFor="ai-monthly-budget" className="whitespace-nowrap text-xs text-[var(--text-muted)]">
                  {t("aiUsage.budget")}
                </label>
                <HintButton label={t("aiUsage.budget")} hint={t("aiUsage.budgetHint")} />
                <input
                  id="ai-monthly-budget"
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step={0.5}
                  className={`${FIELD.replace("w-full", "w-24")} h-8 py-1 text-right tabular-nums`}
                  value={budget}
                  placeholder={t("aiUsage.budgetPlaceholder")}
                  onChange={(event) => setBudget(event.target.value)}
                  onBlur={() => void saveBudget()}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !isImeComposing(event)) event.currentTarget.blur();
                  }}
                />
              </div>
            </div>
            {data.total.calls === 0 ? (
              <p className="pt-3 text-sm text-[var(--text-muted)]">{t("aiUsage.empty")}</p>
            ) : (
              shownRows.length > 0 && (
                <ul className="mt-2 flex flex-col">
                  {shownRows.map((row) => (
                    <li
                      key={row.key}
                      title={tokens(row)}
                      className="grid grid-cols-[minmax(0,1fr)_minmax(3rem,32%)_5rem] items-center gap-3 py-1.5 text-sm"
                    >
                      <span className="min-w-0 truncate text-[var(--text-strong)]">{rowName(row)}</span>
                      <span aria-hidden="true" className="h-1 overflow-hidden rounded-full bg-[var(--surface-card-active)]">
                        <span
                          className="block h-full rounded-full bg-[var(--text-faint)]"
                          style={{ width: `${maxCost > 0 ? (row.costUsd / maxCost) * 100 : 0}%` }}
                        />
                      </span>
                      <span className="text-right tabular-nums text-[var(--text-strong)]">{money(row.costUsd)}</span>
                    </li>
                  ))}
                </ul>
              )
            )}
            {data.total.unpricedCalls > 0 && (
              <p className="pt-2 text-xs text-[var(--text-muted)]">
                {t("aiUsage.unpriced", { count: data.total.unpricedCalls })}
              </p>
            )}
          </div>
        </>
      )}
    </Group>
  );
}
