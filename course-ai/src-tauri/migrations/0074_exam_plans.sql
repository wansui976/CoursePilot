-- 考试日（学习面板「考试倒数」、课桌的考试倒计时小黑板）：原来存在设置表的 exam_plans（只在本机），
-- 现在一场考试一行，进多设备同步：记录类型 ExamPlan，整条后写胜（同 AssistantSkill）。
-- 删除也走 'save'：出件时查不到这条就转成删除信封。不挂外键：课程还没同步过来、或已经删了，
-- 界面上只是不显示这场考试。

CREATE TABLE IF NOT EXISTS exam_plans (
  id          TEXT PRIMARY KEY,
  course_id   TEXT NOT NULL,
  name        TEXT NOT NULL,
  exam_date   TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS sync_content_exam_plans_insert AFTER INSERT ON exam_plans
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'ExamPlan', NEW.id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'ExamPlan', NEW.id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

CREATE TRIGGER IF NOT EXISTS sync_content_exam_plans_update AFTER UPDATE ON exam_plans
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'ExamPlan', NEW.id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'ExamPlan', NEW.id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

CREATE TRIGGER IF NOT EXISTS sync_content_exam_plans_delete AFTER DELETE ON exam_plans
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'ExamPlan', OLD.id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'ExamPlan', OLD.id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

-- 旧数据搬过来（触发器已经建好：开着同步的设备会把它们排进出件箱发出去）。坏条目丢掉，和前端原来的解析一致。
INSERT OR IGNORE INTO exam_plans(id,course_id,name,exam_date,created_at,updated_at)
SELECT json_extract(e.value,'$.id'), json_extract(e.value,'$.courseId'), json_extract(e.value,'$.name'),
       json_extract(e.value,'$.date'),
       CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
FROM settings s, json_each(s.value) e
WHERE s.key='exam_plans' AND json_valid(s.value) AND json_type(s.value)='array'
  AND json_type(e.value,'$.id')='text' AND json_type(e.value,'$.courseId')='text'
  AND json_type(e.value,'$.name')='text' AND json_type(e.value,'$.date')='text'
  AND json_extract(e.value,'$.date') GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]';

DELETE FROM settings WHERE key='exam_plans';
