import type { QuizSetStyle, QuizSkill, QuizStyle } from "@/lib/types";

/** 出题风格，按在界面上排列的顺序。键与后端 `pipeline::quiz::QuizStyle::id` 一致。 */
export const QUIZ_STYLES: QuizStyle[] = ["recall", "apply", "correct", "contrast", "reason"];

/** 一套题能是的风格：上面那些，加上只在有代码的课里出的「写代码」、自己导入的。 */
export const SET_STYLES: QuizSetStyle[] = [...QUIZ_STYLES, "code", "imported"];

/** 「考理解」每题考的推理，和后端 `pipeline::ai::QUIZ_SKILLS` 一致；别的值当没写。 */
export const QUIZ_SKILLS: QuizSkill[] = ["compare", "counterfactual", "diagnose", "predict", "gap"];
