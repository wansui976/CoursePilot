import { Component, type ErrorInfo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/ui/button";
import { describeError, logClientError } from "@/lib/clientLog";
import { humanizeError } from "@/lib/errors";

/**
 * 渲染出错时只把这一块换成错误提示，不让一处报错把整个应用拖下去。
 *
 * `resetKey` 变了就自动清掉错误再试一次（比如换了视频、换了视图），
 * 也可以点提示里的「重试」手动再试。React 只能用类组件接渲染错误，所以这里是个类。
 */
interface Props {
  children: ReactNode;
  /** 出错时在日志里标明是哪一块，方便查。 */
  scope: string;
  /** 变了就重置错误状态。 */
  resetKey?: unknown;
  /** 自定义出错时显示的内容；不给就用通用的提示。 */
  fallback?: (error: unknown, retry: () => void) => ReactNode;
  className?: string;
}

interface State {
  error: unknown;
  failedKey: unknown;
}

const NO_ERROR: unique symbol = Symbol("no-error");

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: NO_ERROR, failedKey: undefined };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    // 出错之后 resetKey 变了：换了内容，再试一次。
    if (state.error !== NO_ERROR && props.resetKey !== state.failedKey) {
      return { error: NO_ERROR, failedKey: props.resetKey };
    }
    if (state.error === NO_ERROR && props.resetKey !== state.failedKey) {
      return { failedKey: props.resetKey };
    }
    return null;
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(`[${this.props.scope}] render error`, error, info.componentStack);
    logClientError(this.props.scope, describeError(error, info.componentStack));
  }

  private retry = () => this.setState({ error: NO_ERROR });

  render() {
    const { error } = this.state;
    if (error === NO_ERROR) return this.props.children;
    if (this.props.fallback) return this.props.fallback(error, this.retry);
    return <SectionCrash error={error} onRetry={this.retry} className={this.props.className} />;
  }
}

function SectionCrash({
  error,
  onRetry,
  className,
}: {
  error: unknown;
  onRetry: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-error-boundary=""
      className={`flex h-full min-h-[220px] items-center justify-center px-4 py-8 ${className ?? ""}`}
    >
      <CrashNote title={t("errorBoundary.title")} description={t("errorBoundary.body")} error={error}>
        <Button size="sm" onClick={onRetry}>{t("common.retry")}</Button>
      </CrashNote>
    </div>
  );
}

/** 渲染出错的说明，和空状态同一种摆法。原始报错多半是英文的程序话，压到最下面一行小字，留着反馈时抄。 */
function CrashNote({
  title,
  description,
  error,
  children,
}: {
  title: string;
  description: string;
  error: unknown;
  children: ReactNode;
}) {
  const { i18n } = useTranslation();
  return (
    <div role="alert" className="ca-empty-state">
      <p className="ca-empty-state-title">{title}</p>
      <p className="ca-empty-state-description">{description}</p>
      <div className="ca-empty-state-action flex-wrap gap-2">{children}</div>
      <p className="mt-5 max-w-[34ch] select-text text-xs leading-relaxed text-[var(--text-faint)] [overflow-wrap:anywhere]">
        {humanizeError(error, i18n.language)}
      </p>
    </div>
  );
}

/**
 * 根路由的兜底页：外壳本身渲染出错时显示（不用路由库自带的英文页）。
 * 「重试」重新渲染；还不行就「重新载入」整个界面。`children` 是外面再接的操作（`app/router` 放「诊断信息」）。
 */
export function AppCrash({
  error,
  reset,
  children,
}: {
  error: unknown;
  reset: () => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div
      // 横屏时刘海 / 挖孔在左右两侧，竖屏在上方：内容让进安全区；dvh 跟着 iOS 地址栏伸缩。
      style={{
        paddingTop: "max(1.5rem, var(--safe-top))",
        paddingRight: "max(1.5rem, var(--safe-right))",
        paddingBottom: "max(1.5rem, var(--safe-bottom))",
        paddingLeft: "max(1.5rem, var(--safe-left))",
      }}
      className="ca-page flex h-full min-h-dvh items-center justify-center"
    >
      <CrashNote title={t("errorBoundary.appTitle")} description={t("errorBoundary.appBody")} error={error}>
        <Button onClick={reset}>{t("common.retry")}</Button>
        <Button variant="ghost" onClick={() => window.location.reload()}>{t("errorBoundary.reload")}</Button>
        {children}
      </CrashNote>
    </div>
  );
}
