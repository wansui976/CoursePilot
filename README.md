<div align="center">

<img src="course-ai/src-tauri/icons/128x128@2x.png" width="96" alt="CoursePilot 图标">

# CoursePilot

**把网课变成记得住的东西**

开源、本地优先的 AI 网课学习工作台：导入一节课，得到字幕、笔记、脑图和练习题，<br>
问答都标出处，再用间隔复习把它记牢。

[![最新版本](https://img.shields.io/github/v/release/wansui976/CoursePilot?style=flat-square&label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC&color=1a6a50)](https://github.com/wansui976/CoursePilot/releases/latest)
[![下载量](https://img.shields.io/github/downloads/wansui976/CoursePilot/total?style=flat-square&label=%E4%B8%8B%E8%BD%BD&color=1a6a50)](https://github.com/wansui976/CoursePilot/releases)
[![Stars](https://img.shields.io/github/stars/wansui976/CoursePilot?style=flat-square&color=555)](https://github.com/wansui976/CoursePilot/stargazers)
[![License: MIT](https://img.shields.io/badge/license-MIT-555?style=flat-square)](./LICENSE)

macOS · Windows · iOS · Android

[**下载**](https://github.com/wansui976/CoursePilot/releases/latest) · [官网](https://wansui976.github.io/CoursePilot/) · [使用指南](GUIDE.md) · [English](./README_en.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/workbench-dark.webp">
  <img src="assets/screenshots/workbench.webp" alt="学习工作台：左边放课，课件讲到随机梯度下降，下面是字幕和直尺进度条；右边是自动生成的本讲要点和重点章节" width="100%">
</picture>

> [!TIP]
> **v0.7.0 新功能**：B 站视频不用下载，直接在应用里放（手机上也行），登录后有 1080P，文稿跟着走，还能截图、提取课件；手机上也能导入和订阅 B 站合集，还能存到本机、没网也能放；教材多认 EPUB 电子书。[完整更新说明 →](.github/release-notes/v0.7.0.md)
>
> **v0.6.1 新功能**：课件手写批注、笔记里直接运行代码、考纲对照、讲给 AI 同学听、本机小模型和 ChatGPT 套餐登录、B 站视频不下载也能学、笔记导出 Word。[完整更新说明 →](.github/release-notes/v0.6.1.md)

## 这是什么

CoursePilot 是一个帮你把网课**学会**、而不只是**看完**的开源应用，电脑和手机都能用。

适合跟着网课自学的人、备考的学生，还有攒了一堆录屏课却一直没空整理的人。

<table>
  <tr>
    <td align="center" width="20%"><b>① 导入</b><br><sub>本地视频、B 站、网盘、PDF / Word / EPUB 教材</sub></td>
    <td align="center" width="20%"><b>② 识别</b><br><sub>语音转成文稿，课件逐页截下来认字</sub></td>
    <td align="center" width="20%"><b>③ 整理</b><br><sub>章节、笔记、脑图、知识点、练习题</sub></td>
    <td align="center" width="20%"><b>④ 学</b><br><sub>边看边记，问答带出处，暂停出板书</sub></td>
    <td align="center" width="20%"><b>⑤ 记</b><br><sub>间隔复习、错题本、模拟考</sub></td>
  </tr>
</table>

- **用你自己的模型**：DeepSeek、通义千问、Kimi、智谱、OpenAI、Claude、Gemini、OpenRouter，或者本机的 Ollama，填上 API Key 就能用，费用直接付给服务商。
- **识别可以不联网**：语音识别（SenseVoice / Qwen3-ASR）和课件 OCR 都能在本机跑，也可以换成云端服务。
- **资料在你手里**：课程、笔记、复习记录都存在本机；多设备同步走你自己的网盘，可以端到端加密。
- **开源免费**：MIT 协议，Tauri 2（Rust + React）写成，macOS、Windows、iOS、Android 一套代码。

## 一节课，从看到记住

<table>
  <tr>
    <td width="50%" valign="top">
      <b>暂停即板书</b><br>
      <sub>停下来点「板书」，AI 读这一段写几行；还能讲一遍，或听两个同学讨论。</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/pause-board-dark.webp">
        <img src="assets/screenshots/pause-board.webp" alt="暂停的视频上滑出一块小黑板，粉笔写着随机梯度下降的公式和要点" width="100%">
      </picture>
    </td>
    <td width="50%" valign="top">
      <b>边看边记</b><br>
      <sub>按 <code>N</code> 记一笔带时间戳；五色高亮、<code>[[</code> 链到别的讲、<code>/</code> 插公式和表格。</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/notes-dark.webp">
        <img src="assets/screenshots/notes.webp" alt="视频旁边的笔记：标题、荧光笔高亮、可点的时间戳" width="100%">
      </picture>
    </td>
  </tr>
  <tr>
    <td valign="top">
      <b>问答带出处，还会画图</b><br>
      <sub>回答标着时间和课件页码，点了就跳回去；讲流程、对比时附一张示意图。</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/assistant-diagram-dark.webp">
        <img src="assets/screenshots/assistant-diagram.webp" alt="AI 助手画出一轮训练的流程图：初始化、前向、反向、更新参数，没收敛就回到前面" width="100%">
      </picture>
    </td>
    <td valign="top">
      <b>复习卡能回看原片</b><br>
      <sub>FSRS-6 排期，按你自己的记性训练参数；翻面就能看出处那一刻、只放那一句。</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/review-cards-dark.webp">
        <img src="assets/screenshots/review-cards.webp" alt="复习卡翻到答案面，下面是出处那一刻的课件画面和重来、困难、良好、容易四个评分" width="100%">
      </picture>
    </td>
  </tr>
  <tr>
    <td valign="top">
      <b>模拟考</b><br>
      <sub>按知识点抽题、薄弱的先抽，限时作答、交卷才判分；答错的进错题本，历次成绩留着。</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/mock-exam-dark.webp">
        <img src="assets/screenshots/mock-exam.webp" alt="模拟考答题页：右上角倒计时和交卷，上面一排题号，当前是一道单选题" width="100%">
      </picture>
    </td>
    <td valign="top">
      <b>学习路线</b><br>
      <sub>知识点合并成一张全课清单，排出先后；该先补哪个、掌握得怎样一目了然。</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/learning-route-dark.webp">
        <img src="assets/screenshots/learning-route.webp" alt="课程知识页按先后排的知识点，第一个是梯度下降，上面写着下一步先复习它" width="100%">
      </picture>
    </td>
  </tr>
  <tr>
    <td valign="top">
      <b>教材也能当课学</b><br>
      <sub>PDF、Word、EPUB 按章拆成几讲，照样出章节、笔记和习题；<code>[p.12]</code> 点了翻到那一页。</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/textbook-dark.webp">
        <img src="assets/screenshots/textbook.webp" alt="教材阅读器：左边是 PDF 原书第一章，右边是带页码的本讲要点和重点章节" width="100%">
      </picture>
    </td>
    <td valign="top">
      <b>课桌主页</b><br>
      <sub>窗外是当地的天色，摊开上次那一讲，待复习、错题和考试倒计时都在手边。</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/desk-dark.webp">
        <img src="assets/screenshots/desk.webp" alt="课桌主页：摊开的笔记本写着上次停在 11:04，下面一页这一讲的目录，旁边是窗和便利贴" width="100%">
      </picture>
    </td>
  </tr>
</table>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/phone-home-dark.webp">
    <img src="assets/screenshots/phone-home.webp" alt="手机上的课程库：继续学习和我的课程" width="30%">
  </picture>
  &nbsp;
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/phone-workbench-dark.webp">
    <img src="assets/screenshots/phone-workbench.webp" alt="手机上看课：上面是视频，下面是本讲要点和重点章节" width="30%">
  </picture>
  &nbsp;
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/phone-review-dark.webp">
    <img src="assets/screenshots/phone-review.webp" alt="手机上复习：卡片和评分键落在拇指够得着的地方" width="30%">
  </picture>
  <br>
  <sub>手机、平板上一样能导入、识别、记笔记和复习；浅色「纸」、深色「黑板」两套主题。</sub>
</p>

## 还能做什么

- **什么课都能导**：本地视频和音频，B 站链接、合集、收藏夹和客户端缓存，YouTube，学习通、小鹅通，网盘里的课（WebDAV、夸克、借 OpenList 连百度 / 阿里）。B 站视频不下载也行：只取字幕，照样有章节、笔记和脑图。字幕文件、烧在画面里的字幕都能直接当文稿。
- **识别在本地也行**：SenseVoice / Qwen3-ASR 本地转写，电脑上能用显卡；也可以用火山引擎、阿里云。课件按换页自动截下来 OCR，公式页交给能看图的模型认。
- **一套资料自动生成**：章节、概览、笔记、脑图、知识点、分章复习资料和复习播客；外语课翻译字幕，导出双语 SRT / VTT。
- **逼你动脑的练习**：五种出题风格、五种题型，选项点了就判；填空认得等价写法，简答能拍纸上的解答交；费曼复述、引导模式。
- **为网课设计的播放器**：直尺进度条标着章节和笔记，精华版跳过水分段，逐句暂停、A-B 复读、画中画，手机熄屏也能接着放。
- **助手能动手**：真算数学题（推导写在草稿纸上），⌘K 搜所有课程，自定义技能，记住你让它记住的事；还能通过 MCP 把课程资料借给别的 AI 工具。
- **换台设备接着学**：用自己的网盘在四端同步（可端到端加密），同一 Wi‑Fi 下手机直接播电脑上的视频，笔记能和 Obsidian 双向同步。
- **数据留在你手里**：资料全存在本地，用你自己的 API Key；只用本地识别和 OCR 可以完全离线。

## 下载

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| macOS | [`.dmg`](https://github.com/wansui976/CoursePilot/releases/latest) | Apple 芯片选 `aarch64`，Intel 选 `x64` |
| Windows | [`.exe` / `.msi`](https://github.com/wansui976/CoursePilot/releases/latest) | x64 |
| Android | [`.apk`](https://github.com/wansui976/CoursePilot/releases/latest) | arm64；B 站和网络链接要在电脑上下载（只取字幕、在 B 站看的不用） |
| iOS / iPadOS | [`.ipa`](https://github.com/wansui976/CoursePilot/releases/latest) | 未签名，需自签 |

<details>
<summary>安装包没签名，打不开怎么办</summary>

- macOS 提示「已损坏，无法打开」：终端运行 `xattr -cr /Applications/course-ai.app` 再打开。
- Windows 出现 SmartScreen：点「更多信息 → 仍要运行」。
- Android：在系统设置里允许「安装未知来源应用」。
- iOS / iPadOS：用 AltStore、Sideloadly 等以自己的 Apple ID 签名安装；自签时 iCloud 同步不可用，网盘同步不受影响。

</details>

**三步上手**：① 建一门课，把视频拖进来或粘贴 B 站链接；② 在 **设置 → 大模型** 填一个 API Key（DeepSeek 等都行）；③ 等它处理完，从概览、笔记、文稿到练习，一路学下去。

语音识别、OCR、网盘、多设备同步怎么配，常见报错怎么办，见 **[使用指南](GUIDE.md)**。

## 和在线「AI 视频总结」有什么不同

| | 在线总结工具 | CoursePilot |
| --- | --- | --- |
| 资料存在哪 | 服务商的服务器 | 你自己的设备 |
| 费用 | 订阅制 | 软件免费开源，按量付自己的 API 费用 |
| 课件 / 板书 | 通常只看字幕 | 自动截取课件页并 OCR，一起交给 AI |
| 学完之后 | 一份总结 | 练习题、知识点、间隔复习、模拟考 |
| 本地视频 | 往往要先上传 | 直接导入，可以完全离线处理 |

## 参与和支持

觉得有用就点个 ⭐ Star；也可以在 [爱发电](https://afdian.com/a/wansui976) 请作者喝杯咖啡。遇到问题或有想法，欢迎提 [Issue](https://github.com/wansui976/CoursePilot/issues) 和 PR（见 [参与贡献](CONTRIBUTING.md)）；想和作者、其他用户直接交流，可以加 QQ 群 **1141308067**。

[![Star History Chart](https://api.star-history.com/svg?repos=wansui976/CoursePilot&type=Date)](https://star-history.com/#wansui976/CoursePilot&Date)

<sub>截图来自界面截图工具的示例课程「机器学习导论」（演示数据，`course-ai/tools/ui-shots` 的 `readme` 等场景），GitHub 深色模式下显示「黑板」主题。[MIT License](./LICENSE)</sub>
