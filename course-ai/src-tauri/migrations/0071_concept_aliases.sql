-- 知识点的其他说法（同义词、缩写、中英文名），JSON 字符串数组。归并同义知识点时记下，
-- 问答和知识点图谱检索按别名也认，知识页写「也叫」。
ALTER TABLE concepts ADD COLUMN aliases TEXT NOT NULL DEFAULT '[]';
