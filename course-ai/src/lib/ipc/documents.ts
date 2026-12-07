import { invoke } from "@tauri-apps/api/core";
import type { DocumentDraft, SectionPlan } from "../documents";
import type { Video } from "../types";

/** 文字教材（PDF / Word）：读文件、导入成几讲、阅读器取原文件。 */
export const documents = {
  /** Word 在后端拆（zip + XML），拿回按页排好的整理稿。 */
  parseDocx: (path: string): Promise<DocumentDraft> => invoke("cmd_parse_docx", { path }),
  /** 导入前读 PDF 原文件（原始二进制），交给 pdf.js 取文字。 */
  readFile: (path: string): Promise<ArrayBuffer> => invoke("cmd_read_document_file", { path }),
  /** 这一讲教材的原文件（阅读器画原书页）。 */
  file: (videoId: string): Promise<ArrayBuffer> => invoke("cmd_document_file", { videoId }),
  /** 按选好的拆法导入成几讲；同一本书同一段再导返回已有的那讲。 */
  import: (
    courseId: string,
    path: string,
    draft: DocumentDraft,
    sections: SectionPlan[],
  ): Promise<Video[]> => invoke("cmd_import_document", { courseId, path, draft, sections }),
  /** 存一讲的封面（这一讲第一页画成的 JPEG，base64）。 */
  saveCover: (videoId: string, jpegBase64: string): Promise<void> =>
    invoke("cmd_save_document_cover", { videoId, jpegBase64 }),
};
