-- 复习排期换成 FSRS-6（fsrs-rs）：默认用官方默认参数，用户可以按自己的复习记录训练一组。
-- 没有这一行就是默认参数。
--
-- 参数进多设备同步：记录类型 SrsParams，只有一条（id='default'），整条后写胜（同 AssistantSkill）。
-- 两台设备参数不一样，同一串复习事件重放出来的排期就不一样，所以参数必须跟着同步；
-- 参数一变（本机训练、恢复默认、收到对端的），所有卡按事件重放重算（sync::apply::refold_all_cards）。
-- 恢复默认 = 删掉这一行，删除也走 'save'：出件时查不到这条就转成删除信封。

CREATE TABLE IF NOT EXISTS srs_params (
  id            TEXT PRIMARY KEY CHECK (id = 'default'),
  params_json   TEXT NOT NULL,     -- FSRS-6 的 21 个参数
  review_count  INTEGER NOT NULL,  -- 训练用了几次复习
  card_count    INTEGER NOT NULL,  -- 涉及几张卡
  log_loss      REAL,              -- 新参数在这批记录上的对数损失
  rmse          REAL,              -- 新参数的预测误差（分箱 RMSE，0..1）
  previous_rmse REAL,              -- 训练前那组参数在同一批记录上的预测误差
  trained_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS sync_content_srs_params_insert AFTER INSERT ON srs_params
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'SrsParams', NEW.id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'SrsParams', NEW.id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

CREATE TRIGGER IF NOT EXISTS sync_content_srs_params_update AFTER UPDATE ON srs_params
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'SrsParams', NEW.id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'SrsParams', NEW.id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;

CREATE TRIGGER IF NOT EXISTS sync_content_srs_params_delete AFTER DELETE ON srs_params
WHEN (SELECT applying FROM sync_apply_guard WHERE singleton=1) = 0
BEGIN
  INSERT INTO sync_outbox(record_type,record_id,operation,changed_at)
  SELECT 'SrsParams', OLD.id, 'save', CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
  ON CONFLICT(record_type,record_id) DO UPDATE SET
    operation='save',changed_at=excluded.changed_at,attempts=0,leased_at=NULL,
    last_error=NULL,version_counter=NULL,version_device=NULL;
  INSERT INTO sync_content_stamps(record_type,record_id,updated_at,device)
  SELECT 'SrsParams', OLD.id, CAST((julianday('now')-2440587.5)*86400000 AS INTEGER), COALESCE((SELECT device_id FROM sync_device_state WHERE singleton=1),'')
  ON CONFLICT(record_type,record_id) DO UPDATE SET updated_at=excluded.updated_at, device=excluded.device;
END;
