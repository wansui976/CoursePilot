/**
 * 课程知识页现在摊开哪一栏（知识点 / 收集册 / 复习资料 / 模拟考），按课程记在本次会话里：
 * 回看视频、从后台任务「查看」回来时还在原处。别处（后台任务、考试倒计时）也能指定打开哪一栏，
 * 知识页已经开着时靠一个窗口事件跟过去。
 */
import type { ExamSpec } from "./ipc/types";

export type KnowledgeSection = "concepts" | "book" | "review" | "exam";

const SECTIONS: readonly KnowledgeSection[] = ["concepts", "book", "review", "exam"];
const storageKey = (courseId: string) => `ca.knowledge.section.${courseId}`;
export const KNOWLEDGE_SECTION_EVENT = "ca:knowledge-section";

export interface KnowledgeSectionDetail {
  courseId: string;
  section: KnowledgeSection;
}

export function asKnowledgeSection(value: string | null | undefined): KnowledgeSection {
  return SECTIONS.includes(value as KnowledgeSection) ? (value as KnowledgeSection) : "concepts";
}

export function readKnowledgeSection(courseId: string): KnowledgeSection {
  try {
    return asKnowledgeSection(sessionStorage.getItem(storageKey(courseId)));
  } catch {
    return "concepts";
  }
}

export function writeKnowledgeSection(courseId: string, section: KnowledgeSection) {
  try {
    sessionStorage.setItem(storageKey(courseId), section);
  } catch {
    // 存不了就只在这次挂载里记着。
  }
}

// 「做一张模拟卷」带过去的出卷参数：模拟考那栏打开时取走一次。
const pendingSpecs = new Map<string, Partial<ExamSpec>>();

/** 取走（只取一次）别处留给这门课的出卷参数。 */
export function takePendingExamSpec(courseId: string): Partial<ExamSpec> | null {
  const spec = pendingSpecs.get(courseId) ?? null;
  pendingSpecs.delete(courseId);
  return spec;
}

/** 指定下次（或现在）打开这门课知识页时摊开哪一栏；带出卷参数时模拟考那栏会直接弹出卷对话框。 */
export function openKnowledgeSection(courseId: string, section: KnowledgeSection, examSpec?: Partial<ExamSpec>) {
  writeKnowledgeSection(courseId, section);
  if (examSpec) pendingSpecs.set(courseId, examSpec);
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<KnowledgeSectionDetail>(KNOWLEDGE_SECTION_EVENT, { detail: { courseId, section } }),
    );
  }
}
