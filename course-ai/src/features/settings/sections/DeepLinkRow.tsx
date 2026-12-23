import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/ui/button";
import { Row } from "@/features/settings/primitives";
import { deepLinkSupport, registerDeepLink, testDeepLink, type LinkSupport } from "@/lib/deepLinks";
import { humanizeError } from "@/lib/errors";

type TestState = "idle" | "testing" | "ok" | "failed";

/**
 * 设置 → 知识库 / Obsidian 里的「时间戳链接」：导出到 Obsidian 的时间戳是 coursepilot:// 链接，
 * 点了要系统把它交给 CoursePilot。这一行说清楚这台电脑上能不能用、为什么不能，并可以「试一下」。
 */
export function DeepLinkRow() {
  const { t } = useTranslation();
  const [support, setSupport] = useState<LinkSupport | null>(null);
  const [test, setTest] = useState<TestState>("idle");
  const [error, setError] = useState("");

  const refresh = () =>
    deepLinkSupport()
      .then(setSupport)
      .catch(() => setSupport(null));
  useEffect(() => {
    void refresh();
  }, []);

  if (!support || support === "unsupported") return null;

  async function runTest() {
    setTest("testing");
    setError("");
    try {
      setTest((await testDeepLink()) ? "ok" : "failed");
    } catch (cause) {
      setTest("failed");
      setError(humanizeError(cause));
    }
  }

  const ok = support === "ready";
  return (
    <>
      <Row label={t("settings.obsidian.links")} layout="inline">
        <div className="flex min-w-0 items-center gap-2" role="status">
          <span
            aria-hidden="true"
            className={`h-2 w-2 flex-none rounded-full ${
              ok && test !== "failed" ? "bg-[var(--status-ok)]" : "bg-[var(--status-warn)]"
            }`}
          />
          <span className="min-w-0 text-[length:var(--fs-sm)] text-[var(--text-normal)]">
            {test === "ok"
              ? t("settings.obsidian.linksTestOk")
              : test === "failed"
                ? t("settings.obsidian.linksTestFailed")
                : t(`settings.obsidian.links_${support}`)}
          </span>
          {support === "not_registered" && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                void registerDeepLink()
                  .then(refresh)
                  .catch((cause) => setError(humanizeError(cause)))
              }
            >
              {t("settings.obsidian.linksRegister")}
            </Button>
          )}
          <Button size="sm" variant="ghost" disabled={test === "testing"} onClick={() => void runTest()}>
            {test === "testing" ? t("settings.obsidian.linksTesting") : t("settings.obsidian.linksTest")}
          </Button>
        </div>
      </Row>
      {(support === "macos_dev_build" || test === "failed" || error) && (
        <p className="px-4 pb-3 text-xs leading-relaxed text-[var(--text-muted)]">
          {error || t(support === "macos_dev_build" ? "settings.obsidian.linksMacDevHint" : "settings.obsidian.linksFailedHint")}
        </p>
      )}
    </>
  );
}
