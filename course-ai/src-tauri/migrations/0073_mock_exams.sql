-- 模拟考成绩：每交一次卷一行，只存本机（和考试倒数一样不跨设备同步；每道题的作答照样
-- 记成学习事件同步，错题照样进错题本）。detail_json 是每道题的 {videoId, stem, type,
-- outcome, elapsedMs, conceptId}。
CREATE TABLE mock_exams (
  id            TEXT PRIMARY KEY,
  course_id     TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  name          TEXT,
  started_at    INTEGER NOT NULL,
  finished_at   INTEGER NOT NULL,
  time_limit_ms INTEGER NOT NULL,
  total         INTEGER NOT NULL,
  correct       INTEGER NOT NULL,
  partial       INTEGER NOT NULL,
  wrong         INTEGER NOT NULL,
  blank         INTEGER NOT NULL,
  score         INTEGER NOT NULL,
  detail_json   TEXT NOT NULL
);
CREATE INDEX idx_mock_exams_course ON mock_exams(course_id, finished_at);
