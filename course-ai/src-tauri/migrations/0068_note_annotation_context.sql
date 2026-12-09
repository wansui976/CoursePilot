-- 铅笔批注锚点的上下文（借鉴 Hypothesis 的 TextQuoteSelector）：原文前后各最多 32 个字
-- （去掉空白和 Markdown 记号后的）。同一段原文出现好几次时靠它认是哪一处；笔记改过、
-- 原文对不上时靠它和原文一起找最像的那段。老批注没有上下文，照旧只按原文找。
ALTER TABLE note_annotations ADD COLUMN prefix TEXT NOT NULL DEFAULT '';
ALTER TABLE note_annotations ADD COLUMN suffix TEXT NOT NULL DEFAULT '';
