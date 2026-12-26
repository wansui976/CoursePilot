import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { skipToken, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { taskMeta } from "@/lib/backgroundTasks";
import { humanizeError } from "@/lib/errors";
import { ipc } from "@/lib/ipc";
import type { LocalRewriteProgress, LocalRewriteReport } from "@/lib/ipc";
import { qk, type ArtifactKind } from "@/lib/queryKeys";
import { Button } from "@/ui/button";
import { GhostSelect } from "@/ui/select";
import { HintButton } from "../primitives";

const REWRITE_KEY = ["local-rewrite"];
const REWRITTEN: ArtifactKind[] = ["chapters", "summary", "mindmap"];
/** 「全部课程」：课程 id 不会是空串。 */
const ALL = "";

/**
 * 设置 → 大模型，模型列表下面一行：默认模型换成了在线的，而有些讲的章节、摘要、脑图还是本机小模型
 * 写的，就问一次要不要重写（全部、只一门课、不用）。没有这样的讲、点过「不用」，这一行不出现。
 *
 * 重写在后端跑，离开设置也接着写（后台任务里看得见）；进度存在 Query 缓存里，回来接得上。
 */
export function LocalRewriteRow() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [scope, setScope] = useState(ALL);
  const [dismissError, setDismissError] = useState("");
  const offerKey = qk.localRewrite.offer();
  const progressKey = qk.localRewrite.progress();
  const offer = useQuery({ queryKey: offerKey, queryFn: () => ipc.localRewrite.offer(), staleTime: 0 }).data;
  const progress = useQuery<LocalRewriteProgress>({
    queryKey: progressKey,
    queryFn: skipToken,
    gcTime: Infinity,
  }).data;

  const rewrite = useMutation({
    mutationKey: REWRITE_KEY,
    meta: taskMeta("local-rewrite", {}),
    gcTime: Infinity,
    mutationFn: async (courseId: string | null) => {
      // 归零而不是删掉：删了的话，已经挂着的观察者还盯着旧的那份，收不到后面的进度。
      queryClient.setQueryData<LocalRewriteProgress>(progressKey, { done: 0, total: 0, videoId: null });
      const stopListening = await ipc.localRewrite.onProgress((next) => {
        queryClient.setQueryData(progressKey, next);
        const { videoId } = next;
        if (!videoId) return;
        for (const kind of REWRITTEN) {
          void queryClient.invalidateQueries({ queryKey: qk.artifact(kind, videoId) });
        }
      });
      try {
        return await ipc.localRewrite.run(courseId);
      } finally {
        stopListening();
        // 中途停下的那一讲可能已经写好了一两样，没赶上进度事件。
        for (const kind of REWRITTEN) {
          void queryClient.invalidateQueries({ queryKey: qk.artifacts(kind) });
        }
        void queryClient.invalidateQueries({ queryKey: offerKey });
      }
    },
  });
  // 从 MutationCache 里读：离开再回来，正在跑的那次、刚跑完的那次都还认得。
  const runs = useMutationState({
    filters: { mutationKey: REWRITE_KEY, exact: true },
    select: (mutation) => ({
      status: mutation.state.status,
      report: mutation.state.data as LocalRewriteReport | undefined,
      error: mutation.state.error,
    }),
  });
  const latest = runs[runs.length - 1];

  // 看过结果、离开设置，下次回来就不再说一遍。
  useEffect(
    () => () => {
      const cache = queryClient.getMutationCache();
      for (const mutation of cache.findAll({ mutationKey: REWRITE_KEY, exact: true })) {
        if (mutation.state.status !== "pending") cache.remove(mutation);
      }
    },
    [queryClient],
  );

  if (latest?.status === "pending") {
    const { done = 0, total = 0 } = progress ?? {};
    return (
      <div role="status" className="space-y-2 px-4 py-2.5">
        <div className="flex min-h-[28px] items-center justify-between gap-3">
          <span className="text-sm text-[var(--text-normal)]">
            {total > 0 ? t("localRewrite.running", { done, total }) : t("localRewrite.starting")}
          </span>
          <Button size="sm" variant="ghost" onClick={() => void ipc.localRewrite.cancel()}>
            {t("localRewrite.stop")}
          </Button>
        </div>
        <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--border-subtle)]">
          <div
            className="ca-fill-ink h-full rounded-full"
            style={{ width: `${total > 0 ? Math.max(4, (done / total) * 100) : 4}%` }}
          />
        </div>
      </div>
    );
  }

  const report = latest?.status === "success" ? latest.report : undefined;
  const failure =
    dismissError ||
    (latest?.status === "error"
      ? humanizeError(latest.error)
      : report?.error
        ? report.failed > 0
          ? t("localRewrite.someFailed", { count: report.failed, error: humanizeError(report.error) })
          : humanizeError(report.error)
        : "");
  if (!offer) {
    if (!report || report.rewritten === 0) return null;
    return (
      <p role="status" className="px-4 py-2.5 text-sm text-[var(--text-muted)]">
        {t("localRewrite.done", { count: report.rewritten })}
      </p>
    );
  }

  // 选着的那门课已经没有要重写的了，就回到全部。
  const picked = offer.courses.some((course) => course.id === scope) ? scope : ALL;

  async function dismiss() {
    setDismissError("");
    try {
      await ipc.localRewrite.dismiss();
      queryClient.setQueryData(offerKey, null);
    } catch (error) {
      setDismissError(humanizeError(error));
    }
  }

  return (
    <div className="px-4 py-2.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {/* ⓘ 跟在话的末尾，窄屏折行时也不会单独甩到最右边。 */}
        <span className="min-w-0 flex-[1_1_16em] text-sm text-[var(--text-normal)] [&>button]:ml-1 [&>button]:align-[-0.15em]">
          {t("localRewrite.offer", { count: offer.videos, name: offer.profileName })}
          <HintButton label={t("localRewrite.hintLabel")} hint={t("localRewrite.hint")} />
        </span>
        <span className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {offer.courses.length > 1 && (
            <GhostSelect
              aria-label={t("localRewrite.scope")}
              value={picked}
              onChange={setScope}
              options={[
                { value: ALL, label: t("localRewrite.allCourses") },
                ...offer.courses.map((course) => ({
                  value: course.id,
                  label: t("localRewrite.course", { name: course.name, count: course.videos }),
                })),
              ]}
            />
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setDismissError("");
              rewrite.mutate(picked || null);
            }}
          >
            {t("localRewrite.rewrite")}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void dismiss()}>
            {t("localRewrite.dismiss")}
          </Button>
        </span>
      </div>
      {failure && (
        <p role="alert" className="mt-1.5 text-sm text-[var(--status-err)]">
          {failure}
        </p>
      )}
    </div>
  );
}
