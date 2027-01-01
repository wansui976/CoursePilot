import type {
  ConceptMastery,
  ExamPlan,
  SyllabusBrief,
  SyllabusConcept,
  SyllabusEntry,
} from "@/lib/ipc";
import { isPracticed, isSolid } from "@/lib/mastery";

/** 一条考纲写在行尾的状态。 */
export type SyllabusStatus =
  | "mastered"
  | "practiced"
  | "untouched"
  | "mentioned"
  | "gap"
  /** 还没对照，或者当时对上的现在找不到了。 */
  | "unmapped";

export type SyllabusFilter = "all" | "open" | "gap";

/** 这个知识点在各门课里的 id：一场考试的几门课里重名的算一个。 */
export function conceptIds(concept: SyllabusConcept): string[] {
  return [concept.id, ...concept.twins.map((twin) => twin.id)];
}

/** 一个知识点的学习记录。几门课里都有它时按学得最好的那门算：在哪门课里学会的都算会。 */
export function bestRecord(
  concept: SyllabusConcept,
  masteryById: ReadonlyMap<string, ConceptMastery>,
): ConceptMastery | undefined {
  const records = conceptIds(concept).map((id) => masteryById.get(id));
  return records.find(isSolid) ?? records.find(isPracticed) ?? records.find(Boolean);
}

/**
 * 只看事实、不合成分数。对上的知识点都掌握了、而且把这一条讲全了才算「掌握了」：
 * 只讲到一部分的，学会了那几个也答不全。
 */
export function syllabusStatus(
  entry: SyllabusEntry,
  masteryById: ReadonlyMap<string, ConceptMastery>,
): SyllabusStatus {
  switch (entry.state) {
    case "pending":
    case "lost":
      return "unmapped";
    case "gap":
      return "gap";
    case "mentioned":
      return "mentioned";
    case "concepts": {
      const records = entry.concepts.map((concept) => bestRecord(concept, masteryById));
      if (!entry.partial && records.every(isSolid)) return "mastered";
      return records.some(isPracticed) ? "practiced" : "untouched";
    }
  }
}

export interface SyllabusCounts {
  total: number;
  /** 课里讲到的：对上了知识点，或者讲稿里提到过。 */
  covered: number;
  mastered: number;
  gap: number;
  /** 课里讲到、还没掌握。 */
  open: number;
}

export function countSyllabus(statuses: readonly SyllabusStatus[]): SyllabusCounts {
  const of = (...wanted: SyllabusStatus[]) =>
    statuses.filter((status) => wanted.includes(status)).length;
  const open = of("practiced", "untouched", "mentioned");
  const mastered = of("mastered");
  return { total: statuses.length, covered: open + mastered, mastered, gap: of("gap"), open };
}

export function matchesFilter(status: SyllabusStatus, filter: SyllabusFilter): boolean {
  if (filter === "all") return true;
  if (filter === "gap") return status === "gap";
  return status === "practiced" || status === "untouched" || status === "mentioned";
}

/** 按小节分组，保持考纲原来的先后；同名小节隔开出现的各算各的。 */
export function groupBySection<T extends { section: string }>(
  items: readonly T[],
): { section: string; items: T[] }[] {
  const groups: { section: string; items: T[] }[] = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (last && last.section === item.section) last.items.push(item);
    else groups.push({ section: item.section, items: [item] });
  }
  return groups;
}

/** B 站网页上搜这几个字的网址。 */
export function bilibiliSearchUrl(query: string): string {
  return `https://search.bilibili.com/all?keyword=${encodeURIComponent(query)}`;
}

/** 考几门课的，猜这一条是哪门课的：同一小节里别的条目多半对上了哪门，就是哪门；猜不出给第一门。 */
export function likelyCourse(
  items: readonly SyllabusEntry[],
  entry: SyllabusEntry,
  courses: readonly { id: string }[],
): string {
  const votes = new Map(courses.map((course) => [course.id, 0]));
  for (const other of items) {
    if (other.section !== entry.section) continue;
    for (const { course_id } of [...other.concepts, ...other.hits]) {
      const count = votes.get(course_id);
      if (count !== undefined) votes.set(course_id, count + 1);
    }
  }
  let best = courses[0]?.id ?? "";
  for (const [id, count] of votes) if (count > (votes.get(best) ?? 0)) best = id;
  return best;
}

/** 这门课眼下照哪场考试的考纲来：还没考的里面最近一场导入过考纲的。`plans` 已经按日期排好。 */
export function syllabusExam(
  plans: readonly ExamPlan[],
  briefs: readonly SyllabusBrief[],
  courseId: string,
  today: string,
): ExamPlan | undefined {
  const withSyllabus = new Set(briefs.map((brief) => brief.exam_plan_id));
  return plans.find(
    (plan) => plan.courseIds.includes(courseId) && plan.date >= today && withSyllabus.has(plan.id),
  );
}

/** 考纲对上过知识点没有：一个都没对上，就没法照它抽题、排先后。 */
export function hasMatches(items: readonly SyllabusEntry[]): boolean {
  return items.some((entry) => entry.concepts.length > 0);
}

/**
 * 考纲要求「掌握」「会用」、还没开始学的知识点里先学哪个，照考纲的先后。
 * 考几门课的考纲只说眼前这门课里有的；同一个知识点在别的课里学过了也算学过。
 * 排过学习先后的话，它要先懂的还没学就先学那个（`target` 是考纲要求的那个）。
 */
export function nextRequired(
  items: readonly SyllabusEntry[],
  {
    canStudy,
    started,
    needs,
    step,
  }: {
    /** 有出处、点得开的知识点。 */
    canStudy: (id: string) => boolean;
    /** 讲清过，或者复习过它的卡。 */
    started: (id: string) => boolean;
    needs: ReadonlyMap<string, readonly string[]>;
    /** 在学习先后里排第几；没排过是空的。 */
    step: ReadonlyMap<string, number>;
  },
): { id: string; target: string } | null {
  for (const entry of items) {
    if (entry.level !== "master" && entry.level !== "apply") continue;
    for (const concept of entry.concepts) {
      const ids = conceptIds(concept);
      const target = ids.find(canStudy);
      if (target === undefined || ids.some(started)) continue;
      // 往回找还没学的前置，挑学习先后里最靠前的那个。
      const seen = new Set([target]);
      const queue = [target];
      let first = target;
      for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
        if (canStudy(id) && (step.get(id) ?? Infinity) < (step.get(first) ?? Infinity)) first = id;
        for (const need of needs.get(id) ?? []) {
          if (seen.has(need) || started(need)) continue;
          seen.add(need);
          queue.push(need);
        }
      }
      return { id: first, target };
    }
  }
  return null;
}
