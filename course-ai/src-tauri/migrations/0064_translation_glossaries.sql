-- 字幕翻译的术语表：按「课程 + 目标语言」一份。第一次翻某一讲时 AI 从讲稿里挑术语和译法补进来，
-- 用户可以在文稿页「术语表」里增删改；用户写的永远压过 AI 挑的（见 pipeline/glossary.rs）。
-- 翻译时把这批句子里出现的术语带进提示词，翻完本地检查术语有没有照用，没照用的交给模型改。
--
-- 进多设备同步：记录类型 TranslationGlossary，id 是「课程 id:语言」，挂在课程下面，整条后写胜
-- （同 CourseCover）。extracted_json 记着哪些讲已经挑过术语，另一台设备不再重复挑。

CREATE TABLE IF NOT EXISTS translation_glossaries (
  course_id      TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  lang           TEXT NOT NULL,
  terms_json     TEXT NOT NULL DEFAULT '[]',  -- [{source, target, origin: ai|user}]
  extracted_json TEXT NOT NULL DEFAULT '[]',  -- 已经挑过术语的视频 id
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (course_id, lang)
);

CREATE TRIGGER IF NOT EXISTS sync_content_translation_glossaries_insert AFTER INSERT ON translation_glossaries
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'TranslationGlossary', NEW.course_id || ':' || NEW.lang, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'TranslationGlossary', NEW.course_id || ':' || NEW.lang, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

CREATE TRIGGER IF NOT EXISTS sync_content_translation_glossaries_update AFTER UPDATE ON translation_glossaries
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'TranslationGlossary', NEW.course_id || ':' || NEW.lang, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'TranslationGlossary', NEW.course_id || ':' || NEW.lang, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

CREATE TRIGGER IF NOT EXISTS sync_content_translation_glossaries_delete AFTER DELETE ON translation_glossaries
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'TranslationGlossary', OLD.course_id || ':' || OLD.lang, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'TranslationGlossary', OLD.course_id || ':' || OLD.lang, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;
