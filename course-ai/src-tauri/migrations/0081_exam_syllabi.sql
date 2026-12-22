-- 考纲对照：一场考试一份考纲（原文、拆好的条目、每条对到哪些知识点）。
-- 进多设备同步：记录类型 ExamSyllabus，id 就是考试的 id，整条后写胜（同 ExamPlan）。
-- 删除也走 'save'：出件时查不到这条就转成删除信封。不挂外键：考试可能晚一步才同步过来。
-- items_json：[{id, section, text, level}]；mapping_json：{条目 id: {concepts:[知识点名], coverage, manual, hits:[{video_id, ms}]}}。
-- 对应关系按知识点名字存：重新分析课程以后知识点的 id 会变，名字和别名大多还在。

CREATE TABLE IF NOT EXISTS exam_syllabi (
  exam_plan_id  TEXT PRIMARY KEY,
  source_text   TEXT NOT NULL,
  items_json    TEXT NOT NULL,
  mapping_json  TEXT NOT NULL DEFAULT '{}',
  mapped_at     INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS sync_content_exam_syllabi_insert AFTER INSERT ON exam_syllabi
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'ExamSyllabus', NEW.exam_plan_id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'ExamSyllabus', NEW.exam_plan_id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

CREATE TRIGGER IF NOT EXISTS sync_content_exam_syllabi_update AFTER UPDATE ON exam_syllabi
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'ExamSyllabus', NEW.exam_plan_id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'ExamSyllabus', NEW.exam_plan_id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

CREATE TRIGGER IF NOT EXISTS sync_content_exam_syllabi_delete AFTER DELETE ON exam_syllabi
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'ExamSyllabus', OLD.exam_plan_id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'ExamSyllabus', OLD.exam_plan_id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;
