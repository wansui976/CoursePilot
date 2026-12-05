-- 模拟考试：一张卷子（组卷参数 + 卷面快照）和它的作答记录（可以重做，每次一条）。
--
-- 卷面是出卷那一刻的快照：题库后来重新出题、删套，卷子上的题不跟着变，批改和试卷分析才对得上。
-- 进多设备同步：记录类型 MockExam，按卷子一条（连同全部作答），整条后写胜（同 AssistantSkill）。
-- 删除也走 'save'：出件时查不到这张卷子就转成删除信封（同其它内容记录）。

CREATE TABLE IF NOT EXISTS mock_exams (
  id           TEXT PRIMARY KEY,
  course_id    TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  title        TEXT NOT NULL,
  -- 组卷参数（范围、时长、题型结构、侧重薄弱处、AI 补题……），JSON。
  spec_json    TEXT NOT NULL,
  -- 卷面：大题 → 小题（题目快照、分值、出处），JSON。
  paper_json   TEXT NOT NULL,
  duration_min INTEGER NOT NULL,
  total_points REAL NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_mock_exams_course ON mock_exams(course_id, created_at);

CREATE TABLE IF NOT EXISTS mock_exam_attempts (
  id           TEXT PRIMARY KEY,
  exam_id      TEXT NOT NULL REFERENCES mock_exams(id) ON DELETE CASCADE,
  started_at   INTEGER NOT NULL,
  -- 已用时间（毫秒）：暂停不计，关掉应用再回来接着计。
  elapsed_ms   INTEGER NOT NULL DEFAULT 0,
  -- 作答：小题 key → {choice, judged, blanks, text, flagged, ms}，JSON。
  answers_json TEXT NOT NULL DEFAULT '{}',
  submitted_at INTEGER,
  -- 批改：小题 key → 得分、状态、评语，JSON。交卷前为空。
  grading_json TEXT,
  score        REAL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_mock_exam_attempts_exam ON mock_exam_attempts(exam_id, started_at);

CREATE TRIGGER IF NOT EXISTS sync_content_mock_exams_insert AFTER INSERT ON mock_exams
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'MockExam', NEW.id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'MockExam', NEW.id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

CREATE TRIGGER IF NOT EXISTS sync_content_mock_exams_update AFTER UPDATE ON mock_exams
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'MockExam', NEW.id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'MockExam', NEW.id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

CREATE TRIGGER IF NOT EXISTS sync_content_mock_exams_delete AFTER DELETE ON mock_exams
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'MockExam', OLD.id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'MockExam', OLD.id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

-- 作答改了也算这张卷子改了：整张卷子（连同作答）一起同步。
-- 作答过程中每隔几秒自动保存一次，出件箱按（类型, id）合并，排着的始终只有一条。
CREATE TRIGGER IF NOT EXISTS sync_content_mock_exam_attempts_insert AFTER INSERT ON mock_exam_attempts
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'MockExam', NEW.exam_id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'MockExam', NEW.exam_id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

CREATE TRIGGER IF NOT EXISTS sync_content_mock_exam_attempts_update AFTER UPDATE ON mock_exam_attempts
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'MockExam', NEW.exam_id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'MockExam', NEW.exam_id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

-- 单独删一次作答时整张卷子重发；删卷子时级联删掉的作答也会走到这里，排的是同一条（类型, id），
-- 和卷子删除触发器排的那条合并成一条，出件时查不到卷子就发删除。
CREATE TRIGGER IF NOT EXISTS sync_content_mock_exam_attempts_delete AFTER DELETE ON mock_exam_attempts
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'MockExam', OLD.exam_id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'MockExam', OLD.exam_id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;
