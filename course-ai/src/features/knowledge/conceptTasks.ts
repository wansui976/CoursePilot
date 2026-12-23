import { useCallback, useSyncExternalStore } from "react";
import { useMutationState } from "@tanstack/react-query";
import type { AnalyzeProgress } from "@/lib/ipc";

/*
 * 知识点面板的「分析课程」「生成总结」两个后台任务的状态：进度存在模块级的表里，
 * 离开面板再回来也能接着显示；最新一次任务从 MutationCache 里读。
 */

export type AnalyzeRequest = { requestId: string };
export type SummarizeRequest = { requestId: string };

type AnalyzeSnapshot = {
  status: "idle" | "pending" | "error" | "success";
  submittedAt: number;
  data: number | undefined;
  error: unknown;
  variables: AnalyzeRequest | undefined;
};

type SummarizeSnapshot = {
  status: "idle" | "pending" | "error" | "success";
  submittedAt: number;
  error: unknown;
  variables: SummarizeRequest | undefined;
};

type AnalyzeProgressSnapshot = {
  requestId: string;
  progress: AnalyzeProgress | null;
};

const analyzeProgressByCourse = new Map<string, AnalyzeProgressSnapshot>();
const analyzeProgressListeners = new Map<string, Set<() => void>>();

function notifyAnalyzeProgress(courseId: string) {
  analyzeProgressListeners.get(courseId)?.forEach((listener) => listener());
}

export function startAnalyzeProgress(courseId: string, requestId: string) {
  analyzeProgressByCourse.set(courseId, { requestId, progress: null });
  notifyAnalyzeProgress(courseId);
}

export function updateAnalyzeProgress(
  courseId: string,
  requestId: string,
  progress: AnalyzeProgress,
) {
  if (analyzeProgressByCourse.get(courseId)?.requestId !== requestId) return;
  analyzeProgressByCourse.set(courseId, { requestId, progress: { ...progress } });
  notifyAnalyzeProgress(courseId);
}

export function finishAnalyzeProgress(courseId: string, requestId: string) {
  if (analyzeProgressByCourse.get(courseId)?.requestId !== requestId) return;
  analyzeProgressByCourse.delete(courseId);
  notifyAnalyzeProgress(courseId);
}

function subscribeAnalyzeProgress(courseId: string, listener: () => void) {
  const listeners = analyzeProgressListeners.get(courseId) ?? new Set<() => void>();
  listeners.add(listener);
  analyzeProgressListeners.set(courseId, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) analyzeProgressListeners.delete(courseId);
  };
}

export function useAnalyzeProgress(courseId: string) {
  const subscribe = useCallback(
    (listener: () => void) => subscribeAnalyzeProgress(courseId, listener),
    [courseId],
  );
  const getSnapshot = useCallback(
    () => analyzeProgressByCourse.get(courseId) ?? null,
    [courseId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}

export function analyzeMutationKey(courseId: string) {
  return ["concepts-panel", courseId, "analyze"] as const;
}

export function summarizeMutationKey(courseId: string) {
  return ["concepts-panel", courseId, "summarize"] as const;
}

/**
 * mutation observer 属于当前挂载的面板，但分析在离开页面后仍会继续。
 * 从 MutationCache 读取该课程最新任务，避免重开面板后误回 idle。
 */
export function useLatestAnalyze(mutationKey: ReturnType<typeof analyzeMutationKey>) {
  const snapshots = useMutationState({
    filters: { mutationKey, exact: true },
    select: (mutation) => ({
      status: mutation.state.status,
      submittedAt: mutation.state.submittedAt,
      data: mutation.state.data as number | undefined,
      error: mutation.state.error,
      variables: mutation.state.variables as AnalyzeRequest | undefined,
    }),
  });
  return snapshots.reduce<AnalyzeSnapshot | undefined>(
    (latest, snapshot) =>
      !latest || snapshot.submittedAt >= latest.submittedAt ? snapshot : latest,
    undefined,
  );
}

export function useLatestSummarize(mutationKey: ReturnType<typeof summarizeMutationKey>) {
  const snapshots = useMutationState({
    filters: { mutationKey, exact: true },
    select: (mutation) => ({
      status: mutation.state.status,
      submittedAt: mutation.state.submittedAt,
      error: mutation.state.error,
      variables: mutation.state.variables as SummarizeRequest | undefined,
    }),
  });
  return snapshots.reduce<SummarizeSnapshot | undefined>(
    (latest, snapshot) =>
      !latest || snapshot.submittedAt >= latest.submittedAt ? snapshot : latest,
    undefined,
  );
}
