# CoursePilot 官网主页

一个自包含的静态营销主页（`index.html`），按 `DESIGN-apple.md`（Apple 风格设计系统）生成：单一 Action Blue 强调色、明暗整幅 tile 交替、SF Pro / Inter 字体、pill 形 CTA、唯一产品投影、负字距、17px 正文。页面文案来自项目当前 README 和功能实现边界，强调本地优先、Bilibili / URL 下载、ASR、字幕纠错、AI 笔记、课件 / OCR、课程问答和导出能力。

## 本地预览

```bash
cd website
python3 -m http.server 8000   # 然后打开 http://localhost:8000
```

## 截图资产

页面里的产品图都是真实 CoursePilot 界面截图，统一放在 `screenshots/`（官网自己的一份，和仓库 README 用的 `assets/screenshots/` 互不相干）。

都用截图工具 `course-ai/tools/ui-shots` 拍：13 寸笔记本尺寸（`--device laptop`，1280×800 @2x，缩到 980px 宽字还看得清），示例课放一段现场生成的课件视频（`--lecture-video`，要 ffmpeg），拍完缩到 1600×1000、转 webp（质量 82）：

```bash
cd course-ai
pnpm shots --device laptop --theme light --lecture-video --out /tmp/site-shots \
  --scenes readme,slides,mindmap,assistant,quiz,assistant-scratch,home-shelf,home-desk,collection,notes-pages,concepts,mock-exam,textbook,review-book,settings-sync,webdav-import,folders,local-asr,bilibili-cache,dashboard,slide-ink,code-plot,syllabus,feynman-teach
```

没装中文宋体的机器（比如 Linux 容器）先装 `fonts-noto-cjk`、`fonts-noto-cjk-extra`，不然标题和正文会掉成黑体。示例视频第一次要编码几分钟，存在 `--out` 目录里；分几批拍时用同一个目录就不用重编。

文件名是 `<设备>-<主题>-<场景>[-<小图>]`，下面括号里写的就是「场景-小图」：

| 位置 | 图 | 截图 |
| --- | --- | --- |
| 首屏 / 课件 / 提问三张大图 | `workbench-overview` / `slides` / `assistant` | `readme-workbench`、`slides`、`assistant-answer` |
| v0.6.1 新功能 | `slide-ink` / `code-run` / `syllabus` / `teach-classmate` | `slide-ink`、`code-plot-figure`、`syllabus`、`feynman-teach-talk`（截取对话框那一块） |
| 考试与教材（v0.6.0） | `mock-exam` / `learning-route` / `textbook` / `assistant-diagram` | `mock-exam-result`、`concepts-route`、`textbook`、`readme-assistant` |
| 动手学（v0.5.0） | `fill-quiz` / `math-scratch` / `pause-board` / `bookshelf` | `quiz-fill`、`assistant-scratch-serif`、`readme-board`、`home-shelf` |
| 复习（v0.4.3） | `review-cards` / `collection-book` / `desk` / `notes-tabs` | `readme-review`（截取卡片那一块）、`collection`、`home-desk`、`notes-pages` |
| 多设备（v0.4.2） | `multi-device-sync` / `drive-import` / `drive-add` / `review-book` | `settings-sync-bottom`、`webdav-import-folder`、`webdav-import-add`、`review-book` |
| 练习（v0.4.0） | `quiz-answered` / `quiz-new-set` / `course-folders` / `gpu-asr` | `quiz-answered`、`quiz-new-set`、`folders-root`、`local-asr`（往下滚到露出 GPU 加速） |
| 本地识别（v0.3.9） | `local-asr` / `mobile-local-asr` / `keep-alive` / `bilibili-cache` | `local-asr-models`、手机上的 `local-asr-models` 和 `local-asr-lowmem` 并排、手机上的 `local-asr-queue`、`bilibili-cache` |
| 界面一览 | `mindmap` / `notes` / `quiz` / `concepts` / `dashboard` / `dark-mode` | `mindmap`、`readme-notes`、`quiz`、`concepts`、`dashboard`、黑板主题的 `workbench` |

- 手机的两张（`mobile-local-asr`、`keep-alive`）用 `--device phone` 拍，画上深色圆角边框摆在浅灰底上；`keep-alive` 右边的 Android 通知是模拟器上的真实截图，换图时从旧图里抠出那张通知卡片、重新加阴影。
- 「界面一览」每张都有完整截图（点开看）和一张 4:3、800×600 的 `*-thumb.webp` 局部缩略图（卡片里显示）。

由截图派生的三张 PNG：

- `promo-hero.png`：首屏产品介绍图。
- `promo-workbench.png`：课件 / OCR 介绍图，可作应用商店说明图底稿。
- `og-image.png`：Open Graph / 社交分享卡片，`og:image` 用绝对地址指向它。

替换截图后重新生成：

```bash
python3 website/generate_mock_screenshots.py
```

`og-image.png` 右边叠的是 `workbench-overview` 和 `review-cards`。`screenshot-studio.html` 仍保留为备用的静态模拟截图源。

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
