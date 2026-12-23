import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { qk } from "@/lib/queryKeys";
import { ipc, type TranslateOutcome, type TranslateProgress } from "@/lib/ipc";
import type { TranscriptSegment } from "@/lib/types";
import { useCaptionPrefs, useTranslationLang } from "@/stores/captionPrefs";

/** 文稿翻译：当前译文、翻译任务的进度和结果、术语表弹窗开关。 */
export function useTranscriptTranslation(videoId: string, segments: TranscriptSegment[]) {
  const qc = useQueryClient();
  const captionMode = useCaptionPrefs((s) => s.mode);
  const translationLang = useTranslationLang(segments);
  const setTranslationLang = useCaptionPrefs((s) => s.setLang);
  const setCaptionMode = useCaptionPrefs((s) => s.setMode);
  const translationsQuery = useQuery({
    queryKey: qk.translations(videoId, translationLang),
    queryFn: () => ipc.translation.list(videoId, translationLang),
  });
  const translationByIdx = useMemo(
    () => new Map((translationsQuery.data ?? []).map((row) => [row.segment_idx, row.text])),
    [translationsQuery.data],
  );
  const [translateProgress, setTranslateProgress] = useState<TranslateProgress | null>(null);
  const translateRequest = useRef<string | null>(null);
  // 翻完写一行结果（新翻几句、改了几句、术语表加了几条），点「知道了」收起；用户自己停的不报错。
  const [translateResult, setTranslateResult] = useState<TranslateOutcome | null>(null);
  const [translateStopped, setTranslateStopped] = useState(false);
  const [glossaryOpen, setGlossaryOpen] = useState(false);
  const translate = useMutation({
    mutationFn: () => {
      const requestId = crypto.randomUUID();
      translateRequest.current = requestId;
      setTranslateProgress(null);
      setTranslateResult(null);
      setTranslateStopped(false);
      return ipc.translation.run(videoId, translationLang, requestId, setTranslateProgress);
    },
    onSuccess: (outcome) => {
      setTranslateResult(outcome);
      // 翻完直接切到双语，免得用户还要去找开关。
      if (useCaptionPrefs.getState().mode === "original") setCaptionMode("bilingual");
    },
    onSettled: () => {
      translateRequest.current = null;
      setTranslateProgress(null);
      void qc.invalidateQueries({ queryKey: qk.translations(videoId, translationLang) });
      void qc.invalidateQueries({ queryKey: qk.glossary(videoId, translationLang) });
    },
  });
  const resetTranslate = translate.reset;
  useEffect(() => {
    // 换了视频或语言，上一次的结果和报错不再相关。
    setTranslateResult(null);
    resetTranslate();
  }, [videoId, translationLang, resetTranslate]);

  return {
    captionMode,
    translationLang,
    setTranslationLang,
    translationByIdx,
    translateProgress,
    translateRequest,
    translateResult,
    setTranslateResult,
    translateStopped,
    setTranslateStopped,
    glossaryOpen,
    setGlossaryOpen,
    translate,
  };
}
