-- 知识点先修关系：学 concept_id 之前要先懂 prereq_id（校验成不绕圈的图再存）。
-- 知识点删了边跟着删；重新分析时按名字把边迁到新 id 上。
CREATE TABLE concept_prerequisites (
  concept_id TEXT NOT NULL REFERENCES concepts(id) ON DELETE CASCADE,
  prereq_id  TEXT NOT NULL REFERENCES concepts(id) ON DELETE CASCADE,
  PRIMARY KEY (concept_id, prereq_id),
  CHECK (concept_id <> prereq_id)
);
CREATE INDEX idx_concept_prerequisites_prereq ON concept_prerequisites(prereq_id);

-- 这门课的先修关系什么时候排的（排过但一条边都没有也记着，免得一直提示去排）。
CREATE TABLE concept_prerequisite_runs (
  course_id  TEXT PRIMARY KEY REFERENCES courses(id) ON DELETE CASCADE,
  ranked_at  INTEGER NOT NULL
);

-- 随 CourseKnowledge 记录同步：排过一次、改了边都让这门课的知识记录重新外发。
CREATE TRIGGER IF NOT EXISTS sync_content_prereq_runs_insert AFTER INSERT ON concept_prerequisite_runs
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'CourseKnowledge', NEW.course_id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'CourseKnowledge', NEW.course_id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

CREATE TRIGGER IF NOT EXISTS sync_content_prereq_runs_update AFTER UPDATE ON concept_prerequisite_runs
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'CourseKnowledge', NEW.course_id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'CourseKnowledge', NEW.course_id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

CREATE TRIGGER IF NOT EXISTS sync_content_prerequisites_insert AFTER INSERT ON concept_prerequisites
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'CourseKnowledge', (SELECT course_id FROM concepts WHERE id=NEW.concept_id), 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) WHERE (SELECT course_id FROM concepts WHERE id=NEW.concept_id) IS NOT NULL
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'CourseKnowledge', (SELECT course_id FROM concepts WHERE id=NEW.concept_id), CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'') WHERE (SELECT course_id FROM concepts WHERE id=NEW.concept_id) IS NOT NULL
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;
