import { FolderPlus, Loader2, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { queries } from "@/lib/queries";
import { isMobile } from "@/lib/platform";
import { Button } from "@/ui/button";
import { ChalkboardEmpty } from "@/ui/ChalkboardEmpty";
import { EmptyState } from "@/ui/empty-state";
import { ErrorNote } from "@/ui/ErrorNote";
import { humanizeError } from "@/lib/errors";
import { CourseList, useCreateCourse } from "./CourseList";
import { ResumeSection } from "./LibraryOverview";
import { cn } from "@/lib/utils";

/** 窄屏「课程」Tab 的整屏课程列表：标题行（添加课程、回收站）+ CourseList。 */
export function CourseSidebar({
  selectedCourseId,
  onSelect,
  onClearSelection,
  onOpenRecycleBin,
  onTransientCloseChange,
  onResume,
  className,
}: {
  selectedCourseId: string | null;
  /** 打开课程（folderId 缺省 = 根目录）；侧栏文件夹树里点文件夹会带上它。 */
  onSelect: (id: string, folderId?: string | null) => void;
  onClearSelection?: () => void;
  onOpenRecycleBin?: () => void;
  onTransientCloseChange?: (close: (() => void) | null) => void;
  /**
   * 给了就在课程列表上面加「继续学习」。这一屏就是手机 / 平板竖屏的首页，
   * 打开应用最常做的就是接着上次看，放在最上面一点就回去。
   */
  onResume?: (courseId: string, videoId: string, positionSec: number) => void;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const { createCourse, creatingCourse, createError } = useCreateCourse();
  const { data: courses = [], isSuccess, isError, error, refetch } = useQuery(queries.courses());
  // 手机上不选文件夹，点一下就建好一门课：不写「文件夹」。
  const addLabel = t(isMobile() ? "nav.addCourseMobile" : "nav.addCourseFolder");
  // 一门课都没有：和电脑上一样，把第一步写在黑板上，添加按钮也挪到黑板下面，标题行不再放一份。
  const firstRun = isSuccess && courses.length === 0;

  return (
    <aside aria-label={t("nav.courseSidebar")} className={cn("ca-course-screen", className)}>
      {/* 一行装下：左边大标题，右边「添加课程」与回收站。 */}
      <div className="ca-course-screen-head">
        <h1>{t("nav.courseLibrary")}</h1>
        {!firstRun && (
          <button
            type="button"
            aria-label={addLabel}
            className="ca-course-screen-add"
            data-tour="add-course"
            disabled={creatingCourse}
            onClick={() => void createCourse()}
          >
            {creatingCourse ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Plus className="h-4 w-4" />
            )}
            {creatingCourse ? t("nav.addingCourse") : addLabel}
          </button>
        )}
        {onOpenRecycleBin && (
          <button
            type="button"
            aria-label={t("nav.recycleBin")}
            title={t("nav.recycleBin")}
            className="ca-icon-btn flex-none"
            onClick={onOpenRecycleBin}
          >
            <Trash2 className="h-4 w-4" />
          </button>
        )}
      </div>
      {createError && <ErrorNote className="mb-3" error={createError} />}
      {firstRun ? (
        <div className="ca-course-screen-center">
          <ChalkboardEmpty
            title={t("onboarding.title")}
            hint={t(isMobile() ? "onboarding.hintMobile" : "onboarding.hint")}
            steps={[t("onboarding.step1"), t("onboarding.step2"), t("onboarding.step3")]}
            action={
              <Button
                type="button"
                aria-label={addLabel}
                className="ca-touch-44"
                data-tour="add-course"
                disabled={creatingCourse}
                onClick={() => void createCourse()}
              >
                {creatingCourse ? <Loader2 className="h-4 w-4 animate-spin" /> : <FolderPlus className="h-4 w-4" />}
                {creatingCourse ? t("nav.addingCourse") : addLabel}
              </Button>
            }
          />
        </div>
      ) : isError && courses.length === 0 ? (
        <div className="ca-course-screen-center">
          <EmptyState
            title={t("courseList.loadFailed")}
            description={humanizeError(error, i18n.language)}
            action={
              <Button type="button" className="ca-touch-44" onClick={() => void refetch()}>
                <RefreshCw className="h-4 w-4" />
                {t("common.retry")}
              </Button>
            }
          />
        </div>
      ) : (
        <>
          {onResume && <ResumeSection courses={courses} onResume={onResume} />}
          <div className="ca-section-head">
            <h2>{t("nav.myCourses")}</h2>
          </div>
          <div className="ca-nav">
            <CourseList
              selectedCourseId={selectedCourseId}
              onSelect={onSelect}
              onClearSelection={onClearSelection}
              onTransientCloseChange={onTransientCloseChange}
              boardThumbs
            />
          </div>
        </>
      )}
    </aside>
  );
}
