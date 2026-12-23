-- 每份 AI 产物是哪个模型写的：换成在线模型后，好提议把本机小模型（local:…）写的章节、摘要、脑图重写一遍。
-- 以前的记录为空，当作在线模型写的；用户自己改过的脑图也清成空，不再提议重写。
ALTER TABLE ai_artifact_sources ADD COLUMN model TEXT;
