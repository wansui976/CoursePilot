-- B 站在线学习：只存链接、在 B 站看、回来记带时间的笔记。
-- 原来按课程一个 JSON 存在设置表（bilibili_online_course_<课程 id>），只在本机、搜不到。
-- 现在每个视频（分 P）一行，进多设备同步：记录类型 OnlineStudy，按视频一条，整条后写胜
-- （同 AssistantSkill）；删除也走 'save'，出件时查不到这条就转成删除信封。
--
-- id 是「课程 id:BV 号:分 P」：两台设备各自存了同一个视频，同步过来是同一条，不会变两份。
-- notes_json 是 [{"ms":95000,"text":"…"}]，按时间排好。
-- 课程移进回收站时留着（还能恢复）；课程行真被删掉时级联删。

CREATE TABLE IF NOT EXISTS online_study_videos (
  id          TEXT PRIMARY KEY,
  course_id   TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  url         TEXT NOT NULL,
  title       TEXT NOT NULL,
  start_ms    INTEGER,
  notes_json  TEXT NOT NULL DEFAULT '[]',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_online_study_videos_course ON online_study_videos(course_id, created_at);

CREATE TRIGGER IF NOT EXISTS sync_content_online_study_insert AFTER INSERT ON online_study_videos
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'OnlineStudy', NEW.id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'OnlineStudy', NEW.id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

CREATE TRIGGER IF NOT EXISTS sync_content_online_study_update AFTER UPDATE ON online_study_videos
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'OnlineStudy', NEW.id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'OnlineStudy', NEW.id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

CREATE TRIGGER IF NOT EXISTS sync_content_online_study_delete AFTER DELETE ON online_study_videos
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'OnlineStudy', OLD.id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'OnlineStudy', OLD.id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

-- 搬旧数据。旧的 url 已经是规范写法（https://www.bilibili.com/video/BV…，分 P 不是 1 时带 ?p=N）。
-- 触发器建在前面：已经开了同步的设备会把搬过来的数据发出去。
INSERT OR IGNORE INTO online_study_videos(id,course_id,url,title,start_ms,notes_json,created_at,updated_at)
SELECT
  substr(s.key, 24) || ':' || substr(json_extract(j.value,'$.url'), 32, 12) || ':' ||
    CASE WHEN instr(json_extract(j.value,'$.url'), '?p=') > 0
         THEN substr(json_extract(j.value,'$.url'), instr(json_extract(j.value,'$.url'), '?p=') + 3)
         ELSE '1' END,
  substr(s.key, 24),
  json_extract(j.value,'$.url'),
  COALESCE(NULLIF(trim(json_extract(j.value,'$.title')), ''), substr(json_extract(j.value,'$.url'), 32, 12)),
  CASE WHEN json_type(j.value,'$.startMs') IN ('integer','real') AND json_extract(j.value,'$.startMs') >= 0
       THEN CAST(json_extract(j.value,'$.startMs') AS INTEGER) END,
  CASE WHEN json_type(j.value,'$.notes') = 'array' THEN json_extract(j.value,'$.notes') ELSE '[]' END,
  CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) + CAST(j.key AS INTEGER),
  CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
FROM settings s, json_each(s.value) j
WHERE s.key LIKE 'bilibili\_online\_course\_%' ESCAPE '\'
  AND json_valid(s.value) AND json_type(s.value) = 'array'
  AND json_type(j.value,'$.url') = 'text'
  AND json_extract(j.value,'$.url') GLOB 'https://www.bilibili.com/video/BV[0-9A-Za-z][0-9A-Za-z][0-9A-Za-z][0-9A-Za-z][0-9A-Za-z][0-9A-Za-z][0-9A-Za-z][0-9A-Za-z][0-9A-Za-z][0-9A-Za-z]*'
  AND substr(s.key, 24) IN (SELECT id FROM courses);

DELETE FROM settings WHERE key LIKE 'bilibili\_online\_course\_%' ESCAPE '\';
DROP TRIGGER IF EXISTS courses_purge_bilibili_online_notes;
