# CoursePilot 官网主页

一个自包含的静态营销主页（`index.html`），按 `DESIGN-apple.md`（Apple 风格设计系统）生成：单一 Action Blue 强调色、明暗整幅 tile 交替、SF Pro / Inter 字体、pill 形 CTA、唯一产品投影、负字距、17px 正文。页面文案来自项目当前 README 和功能实现边界，强调本地优先、Bilibili / URL 下载、ASR、字幕纠错、AI 笔记、课件 / OCR、课程问答和导出能力。

## 本地预览

```bash
cd website
python3 -m http.server 8000   # 然后打开 http://localhost:8000
```

## 截图资产

页面里的产品图都是真实 CoursePilot 界面截图，统一放在 `screenshots/`：

- `workbench-overview.webp`、`slides.webp`、`assistant.webp`：首屏、课件、提问三处大图。
- `local-asr` / `mobile-local-asr` / `keep-alive` / `bilibili-cache`：「v0.3.9 新功能」轮播的四张图，与仓库 `assets/screenshots/` 同名文件一致。界面来自截图工具（`course-ai/tools/ui-shots` 的 `local-asr*`、`bilibili-cache` 场景），`keep-alive` 右侧的 Android 通知栏是模拟器上的真实截图。
- `fill-quiz` / `math-scratch` / `pause-board` / `bookshelf`：「v0.5.0 新功能」轮播的四张图，与仓库 `assets/screenshots/` 同名文件一致。来自截图工具（`quiz` 的 graded、`assistant-scratch` 的 serif、`pause-board`、`home-shelf` 场景），桌面浅色拍完缩到 1600×1000 转 webp。仓库 README 另用 `command-palette`、`bilibili-online` 两张（同名场景）。
- `review-cards` / `collection-book` / `desk` / `notes-tabs`：「v0.4.3 新功能」轮播的四张图，与仓库 `assets/screenshots/` 同名文件一致。来自截图工具（`review` 的 answer 截取卡片一块、`collection`、`home-desk`、`notes-pages` 场景），桌面浅色拍完缩到 1600×1000 转 webp。
- `multi-device-sync` / `drive-import` / `drive-add` / `review-book`：「v0.4.2 新功能」轮播的四张图，与仓库 `assets/screenshots/` 同名文件一致。来自截图工具（`settings-sync` 的 bottom、`webdav-import` 的 folder / add、`review-book` 场景），桌面尺寸拍完缩到 1600×1000 转 webp。
- `quiz-answered` / `quiz-new-set` / `course-folders` / `gpu-asr`：「v0.4.0 新功能」轮播的四张图；`batch-select`、`course-search`、`sidebar-folders` 只在仓库 README 里用。都来自截图工具（`quiz`、`folders`、`selection`、`search`、`sidebar-tree`、`local-asr` 场景）。
- `feynman` / `guided` / `find-explanation` / `highlights`：v0.3.8 的四张图，现在只在「界面一览」之外的仓库 README 里保留（演示课程「机器学习导论」）。
- `mindmap` / `notes` / `quiz` / `concepts` / `dashboard` / `dark-mode`：「界面一览」画廊。每张都有完整截图（点开看）和一张 4:3 的 `*-thumb.webp` 局部缩略图（卡片里显示）。
- 其余（`library`、`transcript`、`settings`）暂未在主页使用。

由截图派生的三张 PNG：

- `promo-hero.png`：首屏产品介绍图，仓库 README 顶部也用它。
- `promo-workbench.png`：课件 / OCR 介绍图，可作应用商店说明图底稿。
- `og-image.png`：Open Graph / 社交分享卡片，`og:image` 用绝对地址指向它。

替换截图后重新生成：

```bash
python3 website/generate_mock_screenshots.py
```

`screenshot-studio.html` 仍保留为备用的静态模拟截图源。

## 动效

主页模仿 Apple 官网的克制产品动效：

- 首屏文字、CTA 和产品图按层级轻微淡入上浮。
- 每个 full-bleed tile 进入视野时做一次 scroll reveal。
- 两张主产品图带低幅度 parallax 和极淡高光扫过。
- 顶部黑色导航在滚动后切到 frosted / translucent 状态。
- `prefers-reduced-motion: reduce` 下关闭 reveal、parallax 和高光，只保留静态页面。

## 交互

- **新功能轮播**（`[data-showcase]`）：分段控件切换截图，进度条走完自动下一项；不在视口、鼠标悬停、页面切到后台时暂停，手动点过就不再自动轮播；左右方向键可切换；reduced-motion 下不自动轮播。没有 JS 时四项依次排开。
- **截图放大**：「界面一览」卡片和新功能截图点开在页内 `<dialog>` 里看大图，Esc 或点遮罩关闭。
- **下载卡片**：按访客系统推荐安装包（Windows / Android / iOS 看 UA；Mac 用 `userAgentData` 的架构或 WebGL 显卡名区分 Apple 芯片和 Intel，分不出来就显示「怎么看芯片」的提示）。版本号、文件大小和直链从 GitHub API 的最新 release 取（会话内缓存一次），取不到时卡片仍指向 release 页。新增平台时同步改卡片的 `data-asset`（按文件名结尾匹配）。
- **转化路径**：处理流程（`#workbench`）之后有一条中段下载 CTA；移动端滚过首屏后底部出现固定下载条（`data-mobile-dock`），进入 `#download` 区域自动收起，并给页面补上安全区留白；导航、页脚、中段和底部条的下载入口都记 `download-cta` 事件（属性 `from` 区分位置）。
- **常见问题**（`#faq`）：下载区上方的折叠问答，同时输出 `FAQPage` 结构化数据。

## 访问统计（Umami Cloud）

`<head>` 里的加载代码默认不启用，在 [Umami Cloud](https://cloud.umami.is) 添加站点 `wansui976.github.io` 后，把 Website ID 填进 `UMAMI_WEBSITE_ID` 即可。不用 Cookie、不收集个人信息；`data-domains` 只统计正式站点，本地预览不计数。

- **自定义事件**：`download`（属性 `platform`：`mac-arm` / `mac-intel` / `windows` / `windows-msi` / `android` / `ios` / `auto`）、`download-cta`（属性 `from`：`nav` / `midpage` / `footer` / `mobile-dock`）、`github`（属性 `from`）、`hero-download`、`hero-whats-new`、`changelog`。
- **渠道来源**：B 站、抖音、微信这类 App 打开链接时通常不带来源，发链接时加上 `?utm_source=bilibili`（或 `xiaohongshu`、`zhihu`、`v2ex`…），Umami 会按 UTM 参数分组。

## SEO（Bing / Google）

- `index.html` 带 canonical、`robots` meta，以及 `SoftwareApplication` / `WebSite` / `FAQPage` 三段 JSON-LD 结构化数据。
- `robots.txt` 与 `sitemap.xml` 随站点一起发布；部署后在 [Bing Webmaster Tools](https://www.bing.com/webmasters) 和 [Google Search Console](https://search.google.com/search-console) 分别提交 sitemap 并请求收录首页。
- Google / Bing 的站点验证 meta（`google-site-verification`、`msvalidate.01`）必须保留，删除会掉验证。
- 首屏产品图用 `preload` + `fetchpriority="high"` 优化 LCP，其余图片懒加载。
- **IndexNow 自动推送**：`2464202f8a454733b1fbd2540d7a5986.txt` 是 IndexNow key 文件（内容即文件名，必须保留）；`.github/workflows/pages.yml` 在每次 Pages 部署成功后 POST `https://api.indexnow.org/indexnow` 推送首页，无需再手动提交。轮换 key 时同步改 key 文件、workflow 里的 `key` / `keyLocation` 和 `check_site.py` 的校验。
- 页面内容里的标题、H2、常见问题按真实搜索词写（AI 网课学习、课程视频转文字、Bilibili 课程笔记、间隔复习等）。

## 验证

```bash
python3 website/check_site.py
```

脚本会检查页面是否包含关键产品能力文案、是否继续使用单一 Action Blue 设计 token、是否包含 Apple 风格动效钩子与 reduced-motion 保护，以及三张宣传图是否存在且是真 PNG。

## 部署

直接把 `website/` 整个目录托管即可（纯静态）：

- **GitHub Pages**：本仓库已提供 `.github/workflows/pages.yml`。在 GitHub 仓库的 **Settings → Pages → Build and deployment** 中把 Source 设为 **GitHub Actions**，之后推送 `main` 上的 `website/**` 改动会自动发布。
- **Vercel / Netlify / Cloudflare Pages**：根目录指向 `website/`，无构建命令。

默认 Pages 地址通常是：

```text
https://wansui976.github.io/CoursePilot/
```

## 上架（App Store / Google Play）前需补齐

这页是营销主页，距离正式上架还差几块**必备资产**，下面是清单：

1. **商店链接**：上架后在 `#download` 区加上 App Store / Google Play 的**官方徽章**和链接（目前手机版走 GitHub release 的 apk / ipa）。
2. **隐私政策 / 使用条款页**：两家商店审核都**强制要求隐私政策 URL**。footer 与导航里的「隐私政策 / 使用条款」目前指向锚点，需替换为真实页面（可在 `website/` 下新增 `privacy.html`、`terms.html`）。
3. **产品截图**：当前 `promo-hero.png`、`promo-workbench.png`、`og-image.png` 已可用于介绍页与分享卡片；上架商店前仍建议换成带真实运行数据的设备截图。
4. **OG 分享图**：`<meta property="og:image">` 指向 `./og-image.png`，已生成 1200×630 方向的分享图。
5. **域名与 theme-color**：按品牌确认。

## 设计令牌来源

所有颜色 / 字号 / 圆角 / 间距 / 组件都取自仓库根的 `DESIGN-apple.md`，并在 `index.html` 顶部的 `:root` 里落为 CSS 变量。改主题色只需改 `--primary` 一处（全站交互色单一，不引入第二强调色）。
