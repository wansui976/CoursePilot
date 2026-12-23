import { useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import {
  AssistantImageError,
  MAX_ASSISTANT_IMAGES,
  prepareAssistantImage,
  type AssistantImage,
} from "@/lib/assistantImages";
import { humanizeError } from "@/lib/errors";

/**
 * 待随下一句发出的附图。只在内存里：切会话、发出去就清掉，不进草稿存储。
 *
 * 粘贴或选中的图片逐张压缩后加进列表；压缩中的张数另记一份，连着粘贴几次时它们都还没落进
 * state，不算上就会超限。
 */
export function useImageAttachments({
  mountedRef,
  setError,
}: {
  mountedRef: RefObject<boolean>;
  setError: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [attachments, setAttachments] = useState<AssistantImage[]>([]);
  const attachmentsRef = useRef<AssistantImage[]>([]);
  attachmentsRef.current = attachments;
  // 正在压缩、还没进列表的张数。
  const preparingImagesRef = useRef(0);
  const [preparingImages, setPreparingImages] = useState(0);

  /** 粘贴或选中的图片：逐张压缩后加进待发列表，超出上限的丢掉并提示。 */
  async function addImages(files: File[]) {
    const room = MAX_ASSISTANT_IMAGES - attachmentsRef.current.length - preparingImagesRef.current;
    if (files.length > room) {
      setError(t("assistant.imageLimit", { count: MAX_ASSISTANT_IMAGES }));
    }
    const accepted = files.slice(0, Math.max(room, 0));
    preparingImagesRef.current += accepted.length;
    setPreparingImages(preparingImagesRef.current);
    for (const file of accepted) {
      try {
        const dataUrl = await prepareAssistantImage(file);
        if (!mountedRef.current) return;
        setAttachments((current) =>
          current.length >= MAX_ASSISTANT_IMAGES
            ? current
            : [...current, { id: crypto.randomUUID(), dataUrl }],
        );
      } catch (e) {
        if (!mountedRef.current) return;
        setError(
          e instanceof AssistantImageError ? t("assistant.imageUnsupported") : humanizeError(e),
        );
      } finally {
        preparingImagesRef.current -= 1;
        if (mountedRef.current) setPreparingImages(preparingImagesRef.current);
      }
    }
  }

  return {
    attachments,
    setAttachments,
    attachmentsRef,
    preparingImages,
    preparingImagesRef,
    addImages,
  };
}
