-- 复习播客：复习资料某一章改写成的两人对谈稿（系统语音念）。只存本机，是个缓存：
-- fingerprint 是写这份稿子时那一章正文的指纹，章节重写过就不再用旧稿。
CREATE TABLE review_podcasts (
  course_id    TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  chapter_idx  INTEGER NOT NULL,
  fingerprint  TEXT NOT NULL,
  lines_json   TEXT NOT NULL,
  generated_at INTEGER NOT NULL,
  PRIMARY KEY (course_id, chapter_idx)
);
