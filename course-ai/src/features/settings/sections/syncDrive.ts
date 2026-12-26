/** 多设备同步：网盘地址下面挂着几个网盘（OpenList）时，同步文件夹放进哪一个。 */

const DEFAULT_FOLDER = "CoursePilot";

const trimSlashes = (path: string) => path.trim().replace(/^\/+|\/+$/g, "");
const isIn = (folder: string, place: string) => folder === place || folder.startsWith(`${place}/`);

/** 同步文件夹现在落在哪个网盘里；一个都没落进就是 null。 */
export function driveOf(folder: string, drives: string[]): string | null {
  const path = trimSlashes(folder);
  return drives.filter((drive) => isIn(path, drive)).sort((a, b) => b.length - a.length)[0] ?? null;
}

/** 把同步文件夹挪进 `drive`：换掉原来那个网盘的名字，里面的路径照旧。 */
export function placeFolder(folder: string, drives: string[], drive: string): string {
  const path = trimSlashes(folder);
  // 网盘挂在下一层时（「网盘/百度」），填的可能只写到上一层：「网盘/CoursePilot」。
  const parent = drive.split("/").slice(0, -1).join("/");
  const place = driveOf(path, drives) ?? (parent && isIn(path, parent) ? parent : "");
  const inside = trimSlashes(path.slice(place.length));
  return `${drive}/${inside || DEFAULT_FOLDER}`;
}

/**
 * 只有一个能选时，不用问就能放进去吗：还没选过网盘（光写了个文件夹名），或者只写到了上一层。
 * 写着别的网盘的不行——那个网盘可能只是暂时没挂上，悄悄换一个会把数据全传到另一家去。
 */
export function canPlaceSilently(folder: string, drive: string): boolean {
  const path = trimSlashes(folder);
  const parent = drive.split("/").slice(0, -1).join("/");
  return !path.includes("/") || (parent !== "" && isIn(path, parent));
}

/** OpenList 的地址常漏 `http://` 和最后的 `/dav/`：补上。写了别的路径就不动。 */
export function openListUrl(url: string): string {
  const text = url.trim();
  if (!text) return "";
  const full = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
  return /^https?:\/\/[^/?#]+\/?$/i.test(full) ? `${full.replace(/\/$/, "")}/dav/` : full;
}
