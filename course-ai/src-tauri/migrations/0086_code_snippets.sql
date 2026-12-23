-- 「跟着敲」：从课件截图里认出来的代码。重新认时整讲替换；从课件算出来的，只在本机，不同步。
CREATE TABLE code_snippets (
  -- 「出现的时刻-同一时刻的第几段」：重新认一遍后同一段的 id 不变，用户自己敲的草稿接得上。
  id TEXT NOT NULL,
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  -- Markdown 围栏上的语言名（python、java……），认不出是空的。
  lang TEXT NOT NULL,
  code TEXT NOT NULL,
  -- vision：能看图的模型照着抄的；ocr：课件识别出的文字，缩进可能不对。
  source TEXT NOT NULL CHECK (source IN ('vision', 'ocr')),
  PRIMARY KEY (video_id, id)
);
-- 认过的讲记一笔：一段都没认出来，和从没认过是两回事。
CREATE TABLE code_snippet_scans (
  video_id TEXT PRIMARY KEY REFERENCES videos(id) ON DELETE CASCADE,
  scanned_at INTEGER NOT NULL
);
