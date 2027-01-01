<div align="center">

<img src="course-ai/src-tauri/icons/128x128@2x.png" width="96" alt="CoursePilot icon">

# CoursePilot

**Turn course videos into something you actually remember.**

An open-source, local-first AI study workbench for video courses: drop in a lecture and get<br>
transcripts, notes, mind maps and quizzes, answers that cite their source, and spaced repetition.

[![Latest release](https://img.shields.io/github/v/release/wansui976/CoursePilot?style=flat-square&color=1a6a50)](https://github.com/wansui976/CoursePilot/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/wansui976/CoursePilot/total?style=flat-square&color=1a6a50)](https://github.com/wansui976/CoursePilot/releases)
[![Stars](https://img.shields.io/github/stars/wansui976/CoursePilot?style=flat-square&color=555)](https://github.com/wansui976/CoursePilot/stargazers)
[![License: MIT](https://img.shields.io/badge/license-MIT-555?style=flat-square)](./LICENSE)

macOS · Windows · iOS · Android

[**Download**](https://github.com/wansui976/CoursePilot/releases/latest) · [Website](https://wansui976.github.io/CoursePilot/) · [Guide](GUIDE_en.md) · [中文](./README.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/workbench-dark.webp">
  <img src="assets/screenshots/workbench.webp" alt="The workbench: the lecture plays on the left, a slide on stochastic gradient descent with subtitles and the ruler progress bar below; on the right, the generated key points and key chapters" width="100%">
</picture>

> [!TIP]
> **New in v0.7.0**: Bilibili videos play right in the app without downloading, on phones too, in 1080P once you sign in, with the transcript following along, screenshots and slide extraction. Phones can import and follow Bilibili collections, and keep lectures for offline viewing. Textbooks can now be EPUB files too. [Full release notes →](.github/release-notes/v0.7.0.md)
>
> **New in v0.6.1**: handwriting on slides, running code right in your notes, checking the exam syllabus against what you know, teaching an AI classmate, an on-device small model and ChatGPT plan sign-in, studying Bilibili videos without downloading them, and Word export for notes. [Full release notes →](.github/release-notes/v0.6.1.md)

## What is CoursePilot?

CoursePilot is an open-source app that helps you **learn** a course, not just get through the videos. It runs on computers and phones.

It's for people teaching themselves from online lectures, students preparing for exams, and anyone with a pile of recorded classes they never got around to organizing.

<table>
  <tr>
    <td align="center" width="20%"><b>① Import</b><br><sub>Local video, Bilibili, cloud drives, PDF / Word / EPUB textbooks</sub></td>
    <td align="center" width="20%"><b>② Recognize</b><br><sub>Speech becomes a transcript; each slide is captured and OCR'd</sub></td>
    <td align="center" width="20%"><b>③ Organize</b><br><sub>Chapters, notes, mind maps, knowledge points, quizzes</sub></td>
    <td align="center" width="20%"><b>④ Study</b><br><sub>Notes as you watch, answers with sources, chalk notes on pause</sub></td>
    <td align="center" width="20%"><b>⑤ Remember</b><br><sub>Spaced repetition, a mistake deck, mock exams</sub></td>
  </tr>
</table>

- **Bring your own model**: DeepSeek, Qwen, Kimi, GLM, OpenAI, Claude, Gemini, OpenRouter, or Ollama on your own machine. Add an API key and pay the provider directly.
- **Recognition can stay offline**: speech recognition (SenseVoice / Qwen3-ASR) and slide OCR can run on your device, or use a cloud service instead.
- **Your data stays with you**: courses, notes and review history live on your device; multi-device sync goes through your own cloud drive and can be end-to-end encrypted.
- **Free and open source**: MIT-licensed, built with Tauri 2 (Rust + React), one codebase for macOS, Windows, iOS and Android.

## From watching to remembering

<table>
  <tr>
    <td width="50%" valign="top">
      <b>Chalk notes on pause</b><br>
      <sub>Pause and tap the board: AI writes a few lines on what was just said, reads them aloud, or stages a short class discussion.</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/pause-board-dark.webp">
        <img src="assets/screenshots/pause-board.webp" alt="A small chalkboard slides over the paused video with the stochastic gradient descent update rule and key points" width="100%">
      </picture>
    </td>
    <td width="50%" valign="top">
      <b>Notes as you watch</b><br>
      <sub>Press <code>N</code> for a timestamped note; highlight in five colors, link lectures with <code>[[</code>, insert formulas and tables with <code>/</code>.</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/notes-dark.webp">
        <img src="assets/screenshots/notes.webp" alt="Notes beside the video: headings, a marker highlight and clickable timestamps" width="100%">
      </picture>
    </td>
  </tr>
  <tr>
    <td valign="top">
      <b>Answers with sources, and diagrams</b><br>
      <sub>Answers cite the time and slide page and jump back on click; processes and comparisons come with a diagram.</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/assistant-diagram-dark.webp">
        <img src="assets/screenshots/assistant-diagram.webp" alt="The AI assistant draws one training round as a flowchart: initialize, forward pass, backward pass, update, and loop back until it converges" width="100%">
      </picture>
    </td>
    <td valign="top">
      <b>Flashcards that show the lecture</b><br>
      <sub>FSRS-6 scheduling trained on your own reviews; flip a card to see the moment it came from and replay that sentence.</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/review-cards-dark.webp">
        <img src="assets/screenshots/review-cards.webp" alt="A flashcard showing its answer, with the source frame from the lecture and the Again, Hard, Good, Easy buttons" width="100%">
      </picture>
    </td>
  </tr>
  <tr>
    <td valign="top">
      <b>Mock exams</b><br>
      <sub>Questions drawn point by point with weak ones first, timed and graded only when you hand in; mistakes go to the mistake deck.</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/mock-exam-dark.webp">
        <img src="assets/screenshots/mock-exam.webp" alt="A mock exam: countdown and hand-in button at the top right, question numbers above a multiple-choice question" width="100%">
      </picture>
    </td>
    <td valign="top">
      <b>A learning route</b><br>
      <sub>Knowledge points merge into one list for the course, ordered by what you need to know first.</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/learning-route-dark.webp">
        <img src="assets/screenshots/learning-route.webp" alt="The knowledge page in learning order, with gradient descent first and a prompt to review it next" width="100%">
      </picture>
    </td>
  </tr>
  <tr>
    <td valign="top">
      <b>Textbooks, too</b><br>
      <sub>A PDF, Word or EPUB book is split into lectures by chapter and gets the same notes and quizzes; <code>[p.12]</code> turns to that page.</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/textbook-dark.webp">
        <img src="assets/screenshots/textbook.webp" alt="The textbook reader: the first chapter of the PDF on the left, key points with page numbers on the right" width="100%">
      </picture>
    </td>
    <td valign="top">
      <b>A study desk</b><br>
      <sub>Your local sky out the window, the lecture you left open, due cards, mistakes and an exam countdown at hand.</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/desk-dark.webp">
        <img src="assets/screenshots/desk.webp" alt="The desk home page: an open notebook stopped at 11:04 with this lecture's contents below, a window and a sticky note beside it" width="100%">
      </picture>
    </td>
  </tr>
</table>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/phone-home-dark.webp">
    <img src="assets/screenshots/phone-home.webp" alt="The library on a phone: continue learning and my courses" width="30%">
  </picture>
  &nbsp;
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/phone-workbench-dark.webp">
    <img src="assets/screenshots/phone-workbench.webp" alt="Watching on a phone: the video on top, key points and chapters below" width="30%">
  </picture>
  &nbsp;
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/phone-review-dark.webp">
    <img src="assets/screenshots/phone-review.webp" alt="Reviewing on a phone: the card and rating buttons within thumb reach" width="30%">
  </picture>
  <br>
  <sub>Import, transcribe, take notes and review on phones and tablets too, in a light "paper" or dark "chalkboard" theme.</sub>
</p>

## What else it does

- **Import almost anything** — local video and audio; Bilibili links, collections, favorites and app caches; YouTube; Chaoxing and Xiaoe-tech; courses on a cloud drive (WebDAV, Quark, Baidu / Aliyun via OpenList). Bilibili videos don't have to be downloaded: subtitles alone are enough for chapters, notes and a mind map. Subtitle files and subtitles burned into the picture become the transcript.
- **Transcribe on your device** — SenseVoice / Qwen3-ASR locally, GPU-accelerated on desktop, or Volcengine and Alibaba Cloud. Slides are captured at each page change and OCR'd; formula pages go to a vision model.
- **Study materials, generated** — chapters, overviews, notes, mind maps, knowledge points, a chaptered review book and review podcasts; subtitle translation with bilingual SRT / VTT export.
- **Practice that makes you think** — five quiz styles and five question types graded on click; fill-in answers accept equivalent forms, short answers can be handed in as a photo; Feynman explanations and a guided mode.
- **A player built for lectures** — a ruler progress bar marking chapters and notes, a highlights cut that fast-forwards or skips the filler, pause after each sentence, A-B repeat, picture-in-picture, and playback that keeps going with the phone screen off.
- **An assistant that acts** — real math with working on scratch paper, a ⌘K palette across every course, your own skills, and memories you approve; an MCP endpoint lends your course material to other AI tools.
- **Pick up on any device** — sync through your own cloud drive (optionally end-to-end encrypted), play videos from your computer on the same Wi‑Fi, and sync notes both ways with Obsidian.
- **Your data stays yours** — everything is stored locally and uses your own API keys; with local transcription and OCR it works fully offline.

The app has Chinese and English interfaces (**Settings → Appearance → Language**); the screenshots show the Chinese one.

## Download

| Platform | Package | Notes |
| --- | --- | --- |
| macOS | [`.dmg`](https://github.com/wansui976/CoursePilot/releases/latest) | `aarch64` for Apple silicon, `x64` for Intel |
| Windows | [`.exe` / `.msi`](https://github.com/wansui976/CoursePilot/releases/latest) | x64 |
| Android | [`.apk`](https://github.com/wansui976/CoursePilot/releases/latest) | arm64; Bilibili and web links download on desktop (subtitles-only lectures work on the phone) |
| iOS / iPadOS | [`.ipa`](https://github.com/wansui976/CoursePilot/releases/latest) | Unsigned; sideload it yourself |

<details>
<summary>The packages aren't signed yet — if one won't open</summary>

- macOS says the app "is damaged and can't be opened": run `xattr -cr /Applications/course-ai.app` in Terminal, then open it.
- Windows shows SmartScreen: click "More info → Run anyway".
- Android: allow "Install unknown apps" in system settings.
- iOS / iPadOS: sign the IPA with your own Apple ID using AltStore, Sideloadly or similar; iCloud sync doesn't work when self-signed, cloud-drive sync does.

</details>

**Three steps to start**: ① create a course and drag in a video or paste a Bilibili link; ② add a model with an API key (DeepSeek works) in **Settings → LLM**; ③ once it's processed, work through the overview, notes, transcript and quizzes.

How to set up speech recognition, OCR, cloud drives and sync, plus common errors: see the **[guide](GUIDE_en.md)**.

## How is this different from online "AI video summary" tools?

| | Online summary tools | CoursePilot |
| --- | --- | --- |
| Where your data lives | The provider's servers | Your own devices |
| Cost | Subscription | Free and open source; pay only for your own API usage |
| Slides / board work | Usually subtitles only | Slide pages captured and OCR'd, sent to the AI together |
| After the lecture | One summary | Quizzes, knowledge points, spaced repetition, mock exams |
| Local videos | Often need uploading first | Imported directly; can be processed fully offline |

## Contributing & support

If it helps, a ⭐ star goes a long way; you can also buy the author a coffee on [Afdian](https://afdian.com/a/wansui976). Bugs and ideas are welcome in [Issues](https://github.com/wansui976/CoursePilot/issues), and so are PRs (see [CONTRIBUTING.md](CONTRIBUTING.md), in Chinese; English PRs are fine). You can also join the QQ group **1141308067** to talk with the author and other users.

[![Star History Chart](https://api.star-history.com/svg?repos=wansui976/CoursePilot&type=Date)](https://star-history.com/#wansui976/CoursePilot&Date)

<sub>Screenshots come from the UI screenshot tool's sample course "Introduction to Machine Learning" (demo data; the `readme` and related scenes in `course-ai/tools/ui-shots`). In GitHub's dark mode they show the "chalkboard" theme. [MIT License](./LICENSE)</sub>
