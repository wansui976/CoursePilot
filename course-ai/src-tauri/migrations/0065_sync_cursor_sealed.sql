-- 网盘同步开了端到端加密以后，每台设备把自己文件夹里的旧明文重写成密文，写完在（加密的）
-- 设备信息里标 sealed。读的一方记下来：以后那台设备文件夹里出现的明文一概不收（可能是冒充的）。
ALTER TABLE sync_remote_cursors ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0;
