-- 课件手写批注：一页课件一行，写在哪一刻、全部笔画。
-- 不锚课件 id：课件会整讲重截，id 会变；锚在视频的 at_ms（这页课件出现时段里面的一刻）。
-- 笔画坐标按原视频画面记（0～16383），所以还要知道课件图裁掉了多少黑边（slides.crop_*）。
-- strokes_json：[{id, tool, color, size, pts:[x,y,压力, x,y,压力, …]}]，颜色存名字不存色值。
-- 只存本机，不同步。

CREATE TABLE IF NOT EXISTS slide_ink (
  id           TEXT PRIMARY KEY,
  video_id     TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  anchor       TEXT NOT NULL DEFAULT 'slide' CHECK (anchor IN ('slide', 'frame')),
  at_ms        INTEGER NOT NULL,
  frame_hash   TEXT NOT NULL DEFAULT '',
  strokes_json TEXT NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_slide_ink_video ON slide_ink(video_id, at_ms);

-- 这张课件图截的时候裁掉的四边占比；NULL 是没裁。
ALTER TABLE slides ADD COLUMN crop_top REAL;
ALTER TABLE slides ADD COLUMN crop_right REAL;
ALTER TABLE slides ADD COLUMN crop_bottom REAL;
ALTER TABLE slides ADD COLUMN crop_left REAL;

-- 已经截好的课件：裁的就是视频上记的那份（手机上不探测黑边，那里本来就是 NULL 或 0）。
UPDATE slides SET
  crop_top    = (SELECT v.crop_top    FROM videos v WHERE v.id = slides.video_id),
  crop_right  = (SELECT v.crop_right  FROM videos v WHERE v.id = slides.video_id),
  crop_bottom = (SELECT v.crop_bottom FROM videos v WHERE v.id = slides.video_id),
  crop_left   = (SELECT v.crop_left   FROM videos v WHERE v.id = slides.video_id)
WHERE EXISTS (
  SELECT 1 FROM videos v
  WHERE v.id = slides.video_id
    AND COALESCE(v.crop_top, 0) + COALESCE(v.crop_right, 0)
      + COALESCE(v.crop_bottom, 0) + COALESCE(v.crop_left, 0) > 0.001
);
