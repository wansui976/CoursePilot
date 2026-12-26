-- 订阅的新一集放进课程的哪个文件夹：订阅时所在的那个，空的是课程根目录。
-- 不设外键（同 videos.folder_id）：文件夹后来被删了，新的一集就放根目录。
ALTER TABLE subscriptions ADD COLUMN folder_id TEXT;
