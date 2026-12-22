-- 讲给同学听：这次复述是一段一段讲给一个 AI 扮的同学听的，把整场对话留着（JSON：
-- 每句是谁说的、说了什么，以及同学故意想错的那处有没有被纠正过来）。自己讲的那些为空。
-- 和 feynman_attempts 一样只在本机，不进同步。
ALTER TABLE feynman_attempts ADD COLUMN dialogue_json TEXT;
