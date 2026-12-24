/**
 * 前端到 Tauri 后端的唯一通道。按领域拆在同目录各文件里，这里汇总成一个 `ipc` 对象：
 * 调用方和测试（`vi.mock("@/lib/ipc")`）都只认这个入口。
 */
import {
  app,
  sync,
  secrets,
  notify,
  settings,
  whisper,
  ocrModel,
  aiUsage,
  backup,
  tools,
  clientStore,
  semantic,
  localLlm,
  code,
  localRewrite,
  remoteSync,
  lanShare,
  mcp,
  webdavImport,
  weather,
  network,
  chatgpt,
  huggingface,
  openrouter,
  workbuddy,
  qoder,
  trae,
} from "./system";
import { downloads } from "./downloads";
import { chaoxing } from "./chaoxing";
import { courses, folders, videos, trash, subscriptions, onlineStudy } from "./library";
export type { OnlineNote, OnlineVideo, OnlineNoteHit } from "./library";
import { srs, stats, concepts, feynman, reviewBook, mockExam, examPlans, syllabus } from "./study";
export { feynmanTopicKey } from "./study";
export type { ExamPlan } from "./study";
import { assistant } from "./assistant";
export type { AssistantMemory, AssistantMemoryList, AssistantSkill, AssistantSkillRef } from "./assistant";
import { pipeline, transcripts, ai, slides, slideInk, clips, exporting, danmaku, translation } from "./media";
import { obsidian } from "./obsidian";
import { documents } from "./documents";

export * from "./types";

export const ipc = {
  app,
  weather,
  network,
  sync,
  clientStore,
  semantic,
  localLlm,
  code,
  localRewrite,
  remoteSync,
  lanShare,
  mcp,
  webdavImport,
  courses,
  folders,
  videos,
  documents,
  trash,
  subscriptions,
  onlineStudy,
  srs,
  mockExam,
  feynman,
  stats,
  concepts,
  reviewBook,
  examPlans,
  syllabus,
  secrets,
  notify,
  assistant,
  settings,
  whisper,
  ocrModel,
  aiUsage,
  chatgpt,
  huggingface,
  openrouter,
  workbuddy,
  qoder,
  trae,
  pipeline,
  transcripts,
  ai,
  slides,
  slideInk,
  clips,
  export: exporting,
  translation,
  backup,
  tools,
  danmaku,
  downloads,
  obsidian,
  chaoxing,
};
