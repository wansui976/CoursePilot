import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useSlideImageUrl } from "./slideImageUrl";

/** 课件面板、搜索结果的缩略图共用这一份。 */
export function SlideImage({
  videoId,
  imagePath,
  alt,
  className,
  fallback,
  onAspect,
}: {
  videoId: string;
  imagePath: string;
  alt: string;
  className: string;
  /** 图还没到这台设备上时摆在原处的东西（这一页认出的字）。 */
  fallback?: ReactNode;
  /** 图一加载好就报宽高比：叠在上面的笔迹要按它对齐。 */
  onAspect?: (aspect: number) => void;
}) {
  const { t } = useTranslation();
  const { src, error } = useSlideImageUrl(videoId, imagePath);

  if (error) {
    return (
      <div
        role="img"
        aria-label={t("slideImage.loadFailed", { alt })}
        className={`${className} grid place-items-center bg-[var(--status-err-bg)] text-xs text-[var(--status-err)]`}
      >
        {t("slideImage.loadFailedText")}
      </div>
    );
  }

  if (imagePath === "" && fallback) {
    return <div className={`${className} bg-[var(--surface-card)]`}>{fallback}</div>;
  }

  if (!src) {
    return <div aria-label={alt} className={`${className} bg-[var(--surface-card)]`} />;
  }

  return (
    <img
      src={src}
      alt={alt}
      className={className}
      onLoad={
        onAspect
          ? (event) => {
              const { naturalWidth, naturalHeight } = event.currentTarget;
              if (naturalWidth > 0 && naturalHeight > 0) onAspect(naturalWidth / naturalHeight);
            }
          : undefined
      }
    />
  );
}
