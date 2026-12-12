-- 导入的 PPT（.pptx）：每讲一份，存读出来的每页文字和演讲者备注（JSON，见 pipeline/pptx.rs）。
-- 只存本机：课件页本身也不同步。
CREATE TABLE slide_decks (
  video_id TEXT PRIMARY KEY REFERENCES videos(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  pages TEXT NOT NULL,
  imported_at INTEGER NOT NULL
);
-- 课件页的文字换成了第几页 PPT 的原文（从 1 起）；NULL 是 OCR 认的或还没认。
-- 有值的页「重新识别」时跳过，免得 OCR 盖掉原文。
ALTER TABLE slides ADD COLUMN deck_page INTEGER;
