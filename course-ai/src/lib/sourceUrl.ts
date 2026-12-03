/** 链接是否指向 B 站（含 b23.tv 短链）。只有 B 站下载需要导入 cookies.txt。 */
export function isBilibiliUrl(value: string) {
  try {
    const host = new URL(value.trim()).hostname.toLowerCase();
    return host === "b23.tv" || host === "bilibili.com" || host.endsWith(".bilibili.com");
  } catch {
    return false;
  }
}

/** 一看就是视频链接的域名（短链、移动版）：标题以它们开头，必是把链接当标题填了。 */
const VIDEO_LINK_HOSTS = ["b23.tv", "bilibili.com", "youtu.be", "youtube.com"];

function bareHost(host: string) {
  return host.trim().toLowerCase().replace(/^www\./, "");
}

function isVideoLinkHost(host: string) {
  return VIDEO_LINK_HOSTS.some((known) => host === known || host.endsWith(`.${known}`));
}

/**
 * 模型给的标题是不是把导入链接又写了一遍（这时卡片会把同一个链接显示两遍）。
 *
 * 不能只看「长得像链接」：`Node.js/React入门`、`Vue.js/TS实战` 也是「xx.yy/…」。
 * 真正要防的是重复，所以只认三种：带 scheme 的（`https://…`）；开头的域名就是这条
 * 链接的域名（`www.bilibili.com/video/…`、省略了 https://）；或者是 B 站 / YouTube
 * 的链接域名（`b23.tv/abc`、`youtu.be/x`）。
 *
 * Rust 端 pipeline/assistant.rs 的 title_repeats_url 与此一致，两边测试共用
 * titleRepeatsUrl.cases.json。
 */
export function titleRepeatsUrl(title: string, url: string) {
  const text = title.trim();
  if (!text || /\s/.test(text)) return false;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) return true;
  const titleHost = bareHost(text.split("/")[0] ?? "");
  if (!titleHost.includes(".")) return false;
  let urlHost = "";
  try {
    urlHost = bareHost(new URL(url.trim()).hostname);
  } catch {
    // url 不合法就只按已知的视频域名判断
  }
  return titleHost === urlHost || isVideoLinkHost(titleHost);
}

/**
 * 需要「高级选项」（Cookie / Referer / userId）的链接：m3u8 直链，或小鹅通的地址。
 * 只有这类链接会走带凭证的 HLS 下载器；别的网站填了也用不上，不必让人看见这几格。
 */
export function needsHlsCredentials(value: string) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return false;
  }
  if (url.pathname.toLowerCase().endsWith(".m3u8")) return true;
  const host = url.hostname.toLowerCase();
  return ["xiaoeknow.com", "xiaoe-tech.com", "xet.citv.cn", "xet.tech"].some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
}

/** 是不是 m3u8 直链。 */
export function isM3u8Url(value: string) {
  try {
    return new URL(value.trim()).pathname.toLowerCase().endsWith(".m3u8");
  } catch {
    return false;
  }
}

/**
 * 小鹅通的课程页 / 店铺页链接（不是 m3u8 直链）：这种链接导入不了，要按步骤从浏览器里拿直链。
 * 视频 CDN 上的分片地址（.ts 等）不算课程页。
 */
export function isXiaoePageUrl(value: string) {
  if (!needsHlsCredentials(value) || isM3u8Url(value)) return false;
  try {
    const path = new URL(value.trim()).pathname.toLowerCase();
    return !/\.(ts|mp4|m4a|aac|key)$/.test(path);
  } catch {
    return false;
  }
}
