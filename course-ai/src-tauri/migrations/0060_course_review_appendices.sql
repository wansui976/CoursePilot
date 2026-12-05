-- 课程级附录独立保存：章节正文或提示词变化后按指纹重新汇总。
ALTER TABLE course_review_books ADD COLUMN appendix_json TEXT;
ALTER TABLE course_review_books ADD COLUMN appendix_fingerprint TEXT;
ALTER TABLE course_review_books ADD COLUMN appendix_generated_at INTEGER;
ALTER TABLE course_review_books ADD COLUMN appendix_error TEXT;
