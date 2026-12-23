-- 手写批注进多设备同步：记录类型 SlideInk，一页一条，id 就是 slide_ink.id。
-- 不是整条后写胜：两台设备写同一页，按笔画取并集（见 commands/slide_ink.rs 的 PageInk）。
-- 擦掉的笔画要留个戳，不然对端那份旧的一来，擦掉的又回来了；撤销回来的也记戳，和擦掉的比先后。
-- 都是 {笔画 id: 毫秒}。一页擦光了行也留着（笔画是空的），戳还有用。

ALTER TABLE slide_ink ADD COLUMN erased_json   TEXT NOT NULL DEFAULT '{}';
ALTER TABLE slide_ink ADD COLUMN restored_json TEXT NOT NULL DEFAULT '{}';

CREATE TRIGGER IF NOT EXISTS sync_content_slide_ink_insert AFTER INSERT ON slide_ink
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'SlideInk', NEW.id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
END;

CREATE TRIGGER IF NOT EXISTS sync_content_slide_ink_update AFTER UPDATE ON slide_ink
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'SlideInk', NEW.id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
END;

-- 只有视频真被删掉时行才会没：出件时转成删除信封，把网盘上那份笔画换掉；对端收到不照做，
-- 它的笔迹跟着它自己那边的视频走。
CREATE TRIGGER IF NOT EXISTS sync_content_slide_ink_delete AFTER DELETE ON slide_ink
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'SlideInk', OLD.id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
END;

-- 已经写过的笔迹排进出件箱（上面的触发器刚建好）。
UPDATE slide_ink SET updated_at = updated_at;
