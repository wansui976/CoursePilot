-- 订阅的新一集只取字幕、不下载视频（建一讲在线看的），只有 B 站的合集能选。
ALTER TABLE subscriptions ADD COLUMN subtitle_only INTEGER NOT NULL DEFAULT 0;
