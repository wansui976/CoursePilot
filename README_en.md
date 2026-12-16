<div align="center">

<img src="course-ai/src-tauri/icons/128x128@2x.png" width="112" alt="CoursePilot icon">

# CoursePilot

**Turn course videos into something you actually remember.**

An open-source, local-first AI study workbench for video courses. Drop in a lecture and get back<br>
transcripts, notes, mind maps, slide OCR, quizzes, cited Q&A, and spaced repetition.

[![Latest release](https://img.shields.io/github/v/release/wansui976/CoursePilot?color=7c4dff)](https://github.com/wansui976/CoursePilot/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/wansui976/CoursePilot/total?color=2ea44f)](https://github.com/wansui976/CoursePilot/releases)
[![Stars](https://img.shields.io/github/stars/wansui976/CoursePilot?style=flat&color=f5a623)](https://github.com/wansui976/CoursePilot/stargazers)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20iOS%20%7C%20Android-lightgrey)

[**⬇️ Download**](https://github.com/wansui976/CoursePilot/releases/latest) · [**🌐 Website**](https://wansui976.github.io/CoursePilot/) · [中文](./README.md) · [Report an issue](https://github.com/wansui976/CoursePilot/issues)

</div>

<p align="center">
  <img src="assets/screenshots/workbench-overview.webp" alt="CoursePilot workbench: the lecture plays on the left; on the right, a generated summary, timestamped key points, and key chapters" width="100%">
</p>

A three-hour lecture — how much do you actually remember?

CoursePilot exists to fix that. Whether it's a public course on Bilibili, a recorded class, or training videos sitting on your drive, drop them in and CoursePilot runs the whole pipeline: transcribe → correct → organize → quiz. Then knowledge points and spaced repetition help you make it stick.

> The app ships with both Chinese and English UIs (**Settings → Appearance → Language**). The screenshots below show the Chinese UI.

## ✨ Highlights

- 🎬 **One lecture, a full study kit** — chapters, overview, illustrated notes, mind map, quiz, and knowledge points, all generated automatically, editable, and exportable.
- ✍️ **Quizzes that make you think** — beyond recall: new situations the lecture never showed, find-the-error and short-answer questions. Choices are graded as you click, every option explains why it is right or wrong, and written answers are graded by the AI against the transcript. Write your own quiz rules. Blanks that take a number or expression can switch to a formula box with an on-screen math keyboard on phones, and “0.5” counts the same as “1/2”.
- 🗂️ **Folders inside a course** — multi-level chapters, drag to organize, move or delete in bulk, and search titles, notes and transcripts in the current folder.
- 🖼️ **Slides included** — detects page turns, captures every slide, and OCRs it, so formulas and definitions that are shown but never spoken still reach the AI.
- 💬 **Answers with sources** — ask about one video or a whole course; answers cite `[mm:ss]` timestamps and slide pages you can click to jump back.
- 📝 **Take notes as you watch** — press `N` to jot a note (the video pauses and a timestamp is inserted), or select transcript text and send it to your notes. Notes hold images and one-click video frame captures, and keep a version history.
- 🧠 **Built for retention** — FSRS-6 spaced repetition with flip cards (the back shows the lecture frame and replays just the source sentence), a memory curve and a mistake deck (and parameters trained on your own reviews), knowledge points merged across videos (and a collection book), each showing the evidence for how well you know it (your last explanation, current card recall, mistakes not yet won back), chaptered review notes for a whole course (each chapter can become a two-voice review podcast read by your system voice), a study heatmap, and weak-topic analysis.
- 🤖 **Run the app in plain language** — the AI assistant searches Bilibili, creates courses, checks your progress, and turns a chat into notes. It asks before changing anything.
- 📺 **Bilibili-friendly** — paste a link to download, batch-import playlists or collections, keep the danmaku and comment threads, and follow collections so new videos import themselves.
- 🌍 **Beyond Bilibili** — YouTube, podcast links and local audio (mp3, m4a…) work too, and foreign-language lectures get one-click translated, bilingual subtitles.
- ☁️ **Courses on a cloud drive** — import straight from Jianguoyun, Synology or Nextcloud; Quark Drive connects with a pasted cookie, and Baidu / Aliyun work through OpenList. Download to the device or just stream.
- 🔄 **Pick up on any device** — sync progress, notes, flashcards and AI materials between Windows, Android, Mac and iOS through your own cloud drive; on the same Wi‑Fi, a phone plays videos straight from your computer.
- 📤 **Made to share** — export a slide-by-slide handout as PDF, and turn notes, mind maps or your study week into share-ready images.
- 🎙️ **Transcribe without a network** — built-in SenseVoice / Qwen3-ASR local recognition makes a quarter to a fifth of the errors of Whisper base on Chinese lectures, and runs on Mac, Windows, iPhone, iPad and Android.
- 🔒 **Your data stays yours** — everything lives on your device and uses your own API keys (stored in the system keychain). It runs fully offline with local transcription and OCR.

## 🆕 Recent updates (v0.6.0)

- **Review that adapts to you** — scheduling moves to FSRS-6, and once you have enough reviews you can train its parameters on your own memory. Flip a card to see the lecture frame it came from and replay just that sentence. Each chapter of the review book can become a two-voice review podcast read aloud by your system voices. Every knowledge point now shows its mastery evidence: what your last explanation covered, how much of its cards you still remember, and which mistakes you haven't won back yet.
- **Practice that feels like the exam** — timed mock exams graded only when you hand in, drawing questions knowledge point by knowledge point with weak ones first, then showing where you lost the most marks. Mark how sure you are before answering; lucky guesses go into the mistake deck too. A new "Reasoning" quiz style tests one kind of reasoning per question instead of memory. Hand in a photo of handwritten working for short-answer questions. Answer blanks in a math input box, with equivalent answers such as "0.5" and "1/2" counted as right. Bring your own questions and cards by pasting them or reading a file, and export exams and daily reviews to your calendar.
- **Knowledge points** — analysing a course now also works out what you need to know before each point, so the knowledge page can show a learning route in order and tell you which prerequisite to shore up first. The same idea under different names across lectures is merged into one point, with the other names kept as aliases.
- **Textbooks** — import a PDF or Word textbook and it is split into lectures by chapter and runs through the same pipeline as a video: chapters, summaries, notes, quizzes and flashcards. `[p.12]` links in notes and answers turn to that page; pages full of formulas and figures can be rewritten by a vision-capable model.
- **Watching** — pause after every sentence for shadowing and dictation. The chalkboard you get on pause can be read aloud, or turned into a short discussion between the teacher and two classmates. On desktop, subtitles burned into the picture can be read with on-device OCR. Subtitles split mid-sentence are re-split by meaning. The slides panel imports a PowerPoint's text and speaker notes. Subtitle translation keeps a per-course glossary, checks every line and fixes only the ones that fail, and exports bilingual SRT / VTT / transcripts. In the chalkboard theme, white-background slides in the video can be darkened.
- **Notes** — highlights in five colors; type `[[` to link to another lecture or a knowledge point, with backlinks under each note and on the knowledge page; type `/` to insert formulas, tables and screenshots, and `$…$` turns into a formula as you type; find and replace, and a Markdown source mode; images pasted from the web are saved locally. Add a one-line request when regenerating notes, crop a screenshot before inserting it, write your own template for "take a note" stamps, read notes aloud with the current sentence highlighted, and pencil margin notes stay with their passage after you edit the note.
- **Assistant** — adds a diagram when it explains a process, sequence, hierarchy or comparison, and the diagram stays a diagram when saved to notes. It remembers what you ask it to (your background, goals, preferences); you confirm every memory. Ask how two knowledge points relate and it follows the course's concept graph to the passages where they come up together. Slide pages whose formulas on-device OCR can't read are re-read by a vision-capable model as LaTeX.
- **Models and network** — one proxy setting in Settings → Network for AI requests, downloads, Bilibili and cloud sync, with Chinese sites and the local network going direct by default. Settings → LLM is now a one-line-per-model list. Balances now cover Kimi, SiliconFlow and OpenRouter. New presets for OpenCode and for WorkBuddy, Qoder and Trae credits (unofficial). Base URLs work even with a full endpoint pasted in, and 404 / 413 errors say what to change.
- **Multi-device sync** — optional end-to-end encryption, so the drive only ever holds ciphertext; when two devices both edit the same note, both sets of edits are merged; exam dates sync; "Continue" picks up the progress saved in the library right after you switch devices.
- **Phones** — turn on background playback to keep a video playing when you switch apps or lock the screen.
- **Smoother** — courses with hundreds of lectures open without a hitch, coming back from a video lands on the card you just watched, and scrolling no longer drops frames.

> Review scheduling uses a new algorithm: the first launch after upgrading converts your existing schedule once. Please update every device to v0.6.0; mixing versions can give different due dates on each device. Turn on end-to-end encryption only after every device is updated — it can't be turned off. The WorkBuddy, Qoder and Trae credit channels are not official APIs: they may break those services' terms, and accounts may be restricted.

<details>
<summary>v0.5.0</summary>

- **Practice that feels like the exam** — new fill-in-the-blank questions with one box per blank, graded blank by blank. The course review book now ends with an appendix: a three-round review plan, a formula sheet, a glossary and flashcards. Export flashcards and quiz questions as an Anki deck; try the "card box" review style; set an exam date and a countdown chalkboard appears on the desk.
- **The assistant really does the math** — matrices, limits, integrals and equations are computed and checked by a built-in engine instead of guessed by the model; multi-step working is written on grid scratch paper, with wrong steps crossed out. Define your own assistant skills (pick one with /name), and ask for a few lines of chalk notes when you pause the video.
- **Obsidian** — send notes with their images and slides, compare and pull back edits made in Obsidian, export knowledge points as linked notes and mind maps as canvases; `coursepilot://` links jump back to the exact second. A read-only MCP endpoint (off by default) lets other local AI tools such as Claude Desktop or Cursor read your course material.
- **More sources** — Chaoxing, Xiaoe-tech and whole Bilibili favorites folders; Bilibili online study keeps only the link while you take timestamped notes; SRT / VTT / ASS / SSA subtitles next to a local video become the transcript with no speech recognition.
- **Playback and notes** — picture-in-picture and a mini player, A-B repeat and a sleep timer; the progress bar is now a ruler marking chapters, notes and clips; the study panel can sit left, right or below; note templates and a handwriting font; a bookshelf style for the library; a ⌘K command palette that searches every course and jumps to "12:30".
- **Fixes** — the Qwen3-ASR download no longer restarts at 78%; subtitle translations into different languages on two devices no longer overwrite each other; fill-in answers containing a slash are graded correctly; large courses open without lag.

> Subtitle-translation sync uses a new format — please update every device to v0.5.0.

</details>

<details>
<summary>v0.4.3</summary>

- **A complete review loop** — flashcards are now paper cards you flip (swipe left for "forgot", right for "remembered" on phones), with a memory curve under the answer. Wrong answers go into a mistake deck you can review on its own, and a new collection book gives every knowledge point a small chalkboard card that lights up when you know it and fades when it's due.
- **Chalkboard covers and a study desk** — course covers are chalkboards: AI picks the subject from the course name, draws it in chalk and writes a few key terms. The home page can become a desk with a window showing your local sky, season and weather, the lecture you left open, and your due cards and mistakes.
- **Notes** — lined / grid / dot / practice-grid paper, index tabs down the edge of long notes, AI margin notes in pencil you can erase, and A4 handout export with a binding margin.
- **Import** — copy videos in over a cable on iPhone, iPad and Android; new imports start processing right away by default; missing subtitles are explained; cloud-drive import no longer imports a video twice.
- **Faster and cheaper** — downloads on Mac and Windows start in a fraction of a second instead of 20+ seconds; multi-device sync no longer gets rate-limited by Jianguoyun.
- **Fixes** — subtitle translations made on the computer now sync to phones; "use current location" no longer crashes on Android and images can be inserted into notes there; transcript search no longer mixes in unrelated passages.

</details>

<details>
<summary>v0.4.2</summary>

- **Multi-device sync** — in Settings → Sync, sign in to Jianguoyun (or any WebDAV drive: Nextcloud, Synology…) and progress, notes and flashcards sync between Windows, Android, Mac and iOS. Transcripts, summaries, quizzes, mind maps and thumbnails come along, so another device doesn't have to transcribe or generate again. Video files can optionally be uploaded and downloaded on other devices in one click.
- **Play over the local network** — turn it on on your computer, and phones and tablets on the same Wi‑Fi play its videos directly: nothing goes to the cloud drive and nothing takes space on the phone. Codecs the phone can't play are converted on the computer first, and a streamed video can be saved to the device.
- **Import courses from a cloud drive** — browse folders on your drive and tick videos to import. Quark Drive connects with a cookie from its website; Baidu Netdisk, Aliyun Drive and 115 work through OpenList (a five-step guide is in the dialog). Download to the device or stream — on phones too.
- **Semantic search and review notes** — find passages by meaning even when your words differ from the lecture's; turn a whole course's notes into chaptered review notes where every point links back to the moment in the video.
- **Cheaper AI** — a "deep thinking" switch for DeepSeek (off by default); turn off individual auto-generated outputs (chapters / summary / notes / quiz / mind map); see your DeepSeek balance, with peak / off-peak pricing.
- **Also** — sort a course by the lecture numbers in titles; faster startup; polished menus and import dialog. Fixed: progress missing after switching devices, assistant history filling up local storage, and "database is locked" when two videos processed at once.

</details>

<details>
<summary>v0.4.1</summary>

- **One-click updates on desktop** — from this version on, the update notice has an "Update now" button: it downloads, verifies the signature, installs and restarts. No more release-page downloads, and no more "damaged" warning on macOS. Getting from v0.4.0 to this version is still a manual install.
- **PaddleOCR on-device OCR** — pick PP-OCRv6 in Settings → Slides / OCR (30 MB download, fully offline). It reads Chinese slides far better than Tesseract — especially worth it on Windows.
- **More accurate local recognition** — desktop can use Qwen3-ASR 1.7B, about a sixth fewer errors than 0.6B on Mandarin; best with a GPU.
- **See what AI costs** — Settings → LLM → Usage & cost shows this month's spend broken down by task, course and model; set a monthly budget and automatic generation pauses when it's reached.
- **Also** — start processing a whole selection at once; volume remembered per course (up to 200% on Windows); large-screen layout, a "recently finished" list in the queue, and a friendlier assistant empty state.
- **Fix** — videos stuck at 100% in the processing queue until you refreshed.

</details>

<details>
<summary>v0.4.0</summary>

- **Quizzes rebuilt to make you think** — four styles: Recall, Apply (new situations not shown in class, judged with what you learned), Find the error, and Tell apart. Two new question types: find-the-error and short answer. Wrong options are misconceptions people really have, similar in length and wording to the right one, and every option explains why it is right or wrong. Single-choice and true/false are graded on click; written answers are graded by the AI against the transcript (correct / partly correct / not yet, with what you missed). "New set" adds questions and keeps the old ones; write rules for every course in **Settings → Study** and for one course under "New set".
- **Course folders** — multi-level folders inside a course: create, rename, color, delete; drop a video on a folder to file it, or "Move to…" another course. The sidebar expands courses into a folder tree. Select in bulk (⌘/Ctrl-click, Shift-click) to move or delete, and search titles and notes in the current folder (optionally transcripts too, jumping straight to the moment). Courses in the sidebar can be reordered and colored.
- **GPU for local recognition** — desktop Qwen3-ASR now runs on llama.cpp: Metal on Mac, Vulkan on Windows (NVIDIA, AMD and integrated GPUs), CPU when no GPU works. Move the model folder to another drive or delete single models. Whisper is gone (three to four times the errors of SenseVoice on Chinese lectures; Qwen3-ASR covers English and 30+ languages).
- **Also** — a processing queue (set how many videos run at once; local recognition runs one at a time instead of fighting over GPU memory); local Ollama is detected and added in one click; deleting videos really frees space (the app's copies on phones, the app's downloads on desktop — your own originals stay); setting explanations moved behind ⓘ.
- **Fixes** — processing stuck after slide OCR and impossible to stop; saving LLM settings before they loaded could overwrite them, and a saved key is now only sent to the address it was saved with.

</details>

<details>
<summary>v0.3.9</summary>

- **New local speech recognition: SenseVoice / Qwen3-ASR** — on three hand-transcribed Chinese lecture recordings, SenseVoice gets 3.6% of words wrong and Qwen3-ASR 2.5%, against 13.4% for Whisper base, the old default. SenseVoice transcribes 10 minutes of audio in a dozen seconds. It is the new default (240 MB); Qwen3-ASR (940 MB) is more accurate and reads a hotword list (shared with Volcengine), so course terminology comes out right. Whisper large-v3-turbo is still there for English or heavily mixed lectures. Full comparison in [`docs/asr-benchmark`](course-ai/docs/asr-benchmark/REPORT.md).
- **Local transcription on phones** — iPhone, iPad and Android can pick "Local recognition": offline and free. A 28-minute lecture takes two and a half minutes on an iPad. Devices without enough memory for Qwen3-ASR get a note in the model list and fall back to SenseVoice instead of crashing.
- **Keeps going when the screen locks** — on Android, processing videos and downloading models runs as a foreground service with a progress notification, even with the screen off. iPhone and iPad keep the screen awake while processing, and on iOS 26 work continues after you switch apps, with progress on the lock screen.
- **Import from the Bilibili app's cache** — "Import a whole folder" recognizes the offline cache of the Bilibili desktop client and the `download` folder copied off a phone. Every part is listed in order; on import the audio and video streams are remuxed into one mp4 without re-encoding, and the cache itself is left untouched.
- **Whisper stops looping and inventing text in silence** — a sentence repeated a dozen times, or "please like and subscribe" style phrases appearing in long pauses, are now detected and removed.
- **Sturdier model downloads** — mirrors in China first; resumes where it stopped, switches source after 30 seconds without data, and verifies SHA-256 for every file. Phones ask before downloading over mobile data.
- **Also** — Volcengine file transcription picks the right resource ID for the model version; on touch screens only the current transcript line shows the correction button; slides of AV1 videos on iPhone / iPad are captured from the transcoded file.

</details>

<details>
<summary>v0.3.8 and earlier</summary>

- **Feynman retelling (v0.3.8)** — explain a chapter in your own words (by voice or text); the AI compares it with the lecture only and marks what you covered, missed or got wrong, each with a jump back to the video.
- **Guided mode (v0.3.8)** — the assistant asks you step by step instead of handing over the answer, with options, graded hints and a progress bar.
- **Find the explanation for a problem (v0.3.8)** — photograph or paste a homework problem and get the parts of the course that explain it, ready to play in sequence.
- **Highlights cut (v0.3.8)** — the AI marks admin notices, small talk and repetition; fast-forward or skip them.
- **LLM settings (v0.3.8)** — OpenAI-compatible, Anthropic, Gemini, Ollama and Azure OpenAI protocols with 11 provider presets and a model picker.
- **Easier note-taking** — press `N` while watching to jot a note; select transcript text and choose “Quote to notes” to add it with its timestamp; paste, drop, or capture the current video frame as an image; a formatting bar is always at hand and pasted Markdown turns into formatting; notes keep a version history and warn you before a large deletion.
- **Focus reading** — the study panel fills the workbench with the text centered while the video keeps playing. Pick Song / Hei / Kai / FangSong reading fonts in three sizes, with proper CJK typesetting.
- **New player bar** — controls float over the video; the progress bar is split at chapters and shows the chapter name on hover; click to play/pause, double-click for full screen; smart speed, silence skipping, black-bar cropping and caption size/background all live under “Playback settings”.
- **Background downloads** — close the import dialog and Bilibili / web videos keep downloading; follow progress, cancel or retry in the processing queue. When Bilibili's CDN cuts the stream, it retries one quality step lower.
- **Simpler UI** — navigation, courses and settings share a single sidebar; pick a sky blue / purple / emerald / orange / red accent or your own; the library tells you when a new version is out.
- **Phones and tablets** — releases now include an Android APK and an (unsigned) iOS / iPadOS package; tablets in portrait split the study area with notes pinned on the right; AV1 videos an iPhone or iPad can't decode are transcoded to H.264 on the device.
- **Windows** — local transcription, slide OCR and database backups were tested on a clean Windows 11; no more console windows popping up during processing.


</details>

Full notes for every version are on the [Releases](https://github.com/wansui976/CoursePilot/releases) page.

## 📸 Screenshots

<table>
  <tr>
    <td width="50%"><b>v0.5.0 · Fill-in-the-blank, graded blank by blank</b><br><img src="assets/screenshots/fill-quiz.webp" alt="A fill-in-the-blank question about the update rule: the first blank is marked right in green, the second wrong in red with the correct answer beside it, and the accepted answers listed below"></td>
    <td width="50%"><b>v0.5.0 · Real math in the assistant, worked on scratch paper</b><br><img src="assets/screenshots/math-scratch.webp" alt="The assistant works through gradient descent with learning rate 1.2 on grid scratch paper: five numbered steps, one crossed-out mistake, and a boxed answer"></td>
  </tr>
  <tr>
    <td><b>v0.5.0 · Chalk notes on pause, and the ruler progress bar</b><br><img src="assets/screenshots/pause-board.webp" alt="A small chalkboard slides into the paused video with the stochastic gradient descent formula and two key points, and the progress bar below shows minute ticks, chapter marks, pencil marks and highlighter clips"></td>
    <td><b>v0.5.0 · The bookshelf library</b><br><img src="assets/screenshots/bookshelf.webp" alt="The library as a walnut bookcase: each course is a cloth-bound book whose spine grows thicker with more lectures, ending with a wooden bookend"></td>
  </tr>
  <tr>
    <td><b>v0.5.0 · ⌘K command palette across every course</b><br><img src="assets/screenshots/command-palette.webp" alt="The command palette searching for gradient: a matching video on top, and matching lines from notes and transcripts below with their timestamps"></td>
    <td><b>v0.5.0 · Bilibili online study: keep the link, take timed notes</b><br><img src="assets/screenshots/bilibili-online.webp" alt="The Bilibili online study dialog: a saved video on the left, buttons to open Bilibili at 00:30 or download and process it, and three timestamped notes you can edit or delete"></td>
  </tr>
  <tr>
    <td width="50%"><b>v0.4.3 · The study desk: window, due cards, mistakes, course deck</b><br><img src="assets/screenshots/desk.webp" alt="The desk home page: a night window and a sticky note on the left, the last lecture open in the middle, 12 cards due and the mistake deck on the right, and the course deck below"></td>
    <td width="50%"><b>v0.4.3 · Flip-card review with a memory curve</b><br><img src="assets/screenshots/review-cards.webp" alt="A review card showing its answer, with links to the source and the memory curve, and the four rating keys: again, hard, good, easy"></td>
  </tr>
  <tr>
    <td><b>v0.4.3 · Collection book and mistake deck</b><br><img src="assets/screenshots/collection-book.webp" alt="The collection book: 1 of 4 lit, 1 fading, small chalkboard cards grouped by topic, and the red-edged mistake deck below"></td>
    <td><b>v0.4.3 · Index tabs on long notes</b><br><img src="assets/screenshots/notes-tabs.webp" alt="A long note with a row of index tabs down the right edge; the tab for the current section sticks out"></td>
  </tr>
  <tr>
    <td width="50%"><b>v0.4.2 · Multi-device sync and local-network playback</b><br><img src="assets/screenshots/multi-device-sync.webp" alt="Sync settings: sync on, last synced 4 minutes ago, a video uploading at 42%, local-network playback on at 192.168.1.5, and a device list with this Mac, a Windows PC and an Android phone"></td>
    <td width="50%"><b>v0.4.2 · Import from a cloud drive, download or stream</b><br><img src="assets/screenshots/drive-import.webp" alt="The cloud-drive import dialog browsing a course folder on Baidu Netdisk, five lectures ticked in order, with the download / stream switch and 5 selected · 2.2 GB"></td>
  </tr>
  <tr>
    <td><b>v0.4.2 · Add a drive: OpenList, Quark, Jianguoyun…</b><br><img src="assets/screenshots/drive-add.webp" alt="Add a drive: cards for OpenList, Quark Drive, Jianguoyun, Nextcloud, Synology NAS and other WebDAV, followed by the address, user name and password"></td>
    <td><b>v0.4.2 · Course review notes that link back to the video</b><br><img src="assets/screenshots/review-book.webp" alt="The review notes tab: a chapter list on the left and chapter 1 on gradient descent on the right, with goals and points each followed by a video timestamp"></td>
  </tr>
  <tr>
    <td width="50%"><b>v0.4.0 · Quizzes graded on click, every option explained</b><br><img src="assets/screenshots/quiz-answered.webp" alt="An Apply-style question: the wrong pick marked red with a cross, the right one green with a check, a one-line reason under each option, then the explanation and a rewatch link"></td>
    <td width="50%"><b>v0.4.0 · New set: pick a style, write this course's rules</b><br><img src="assets/screenshots/quiz-new-set.webp" alt="The new-set dialog with four styles, this course's quiz requirements and a replace switch"></td>
  </tr>
  <tr>
    <td><b>v0.4.0 · Chapters as folders</b><br><img src="assets/screenshots/course-folders.webp" alt="A course page with two chapter folders whose covers are mosaics of their videos"></td>
    <td><b>v0.4.0 · GPU-accelerated Qwen3-ASR, models on any drive</b><br><img src="assets/screenshots/gpu-asr.webp" alt="Speech recognition settings: processing queue, Qwen3-ASR, GPU switch, hotwords, model folder with change and delete"></td>
  </tr>
  <tr>
    <td width="50%"><b>v0.3.9 · Local recognition: SenseVoice / Qwen3-ASR</b><br><img src="assets/screenshots/local-asr.webp" alt="Local recognition settings: Qwen3-ASR selected, course terms in the hotword box, and the model list with SenseVoice, Qwen3-ASR and Whisper sizes and install state"></td>
    <td width="50%"><b>v0.3.9 · Transcribe on the phone, even with the screen locked</b><br><img src="assets/screenshots/keep-alive.webp" alt="Left: the phone's processing queue transcribing locally with SenseVoice at 46%. Right: an Android notification showing processing progress at 41%"></td>
  </tr>
  <tr>
    <td><b>v0.3.9 · Low-memory phones fall back to SenseVoice</b><br><img src="assets/screenshots/mobile-local-asr.webp" alt="Two iPhones: one with Qwen3-ASR and hotwords set, the other marking Qwen3-ASR as needing more memory than the device has"></td>
    <td><b>v0.3.9 · Import from the Bilibili app's cache</b><br><img src="assets/screenshots/bilibili-cache.webp" alt="Folder import listing parts P1 to P6 of a course, each tagged as Bilibili cache, plus an ordinary screen recording"></td>
  </tr>
  <tr>
    <td width="50%"><b>New player bar and playback settings</b><br><img src="assets/screenshots/player.webp" alt="Floating player bar with a chapter-segmented progress bar and the current chapter name; the playback settings menu holds smart speed, silence skipping, black-bar cropping, and caption size and background"></td>
    <td width="50%"><b>Select transcript text, send it to your notes</b><br><img src="assets/screenshots/transcript.webp" alt="Transcript following playback; selecting a line shows Ask AI / Quote to notes / Make cloze card"></td>
  </tr>
  <tr>
    <td><b>Notes: formatting bar, frame capture, clickable timestamps</b><br><img src="assets/screenshots/notes.webp" alt="Notes editor with a formatting bar and clickable timestamps in the text"></td>
    <td><b>Focus reading</b><br><img src="assets/screenshots/focus-reading.webp" alt="Focus reading: the study panel fills the workbench with the notes centered"></td>
  </tr>
  <tr>
    <td><b>Ask the course, get cited answers</b><br><img src="assets/screenshots/assistant.webp" alt="The assistant explains the case-summary format and cites the 21:42 segment of lecture 17"></td>
    <td><b>Automatic slide capture + batch OCR</b><br><img src="assets/screenshots/slides.webp" alt="Slides tab: captured slide thumbnails with page numbers and timestamps"></td>
  </tr>
  <tr>
    <td><b>Mind map</b><br><img src="assets/screenshots/mindmap.webp" alt="Generated mind map of the lecture, branching by passage"></td>
    <td><b>Quizzes that feed spaced repetition</b><br><img src="assets/screenshots/quiz.webp" alt="Quiz generated from the lecture; the revealed answer has an explanation and a jump-to timestamp"></td>
  </tr>
  <tr>
    <td><b>Course knowledge across videos</b><br><img src="assets/screenshots/concepts.webp" alt="Course knowledge page: knowledge points grouped by topic, each showing how many videos and sources cover it"></td>
    <td><b>Dashboard: heatmap and continue learning</b><br><img src="assets/screenshots/dashboard.webp" alt="Dashboard with continue learning, review status, study time today and this week, and a study heatmap"></td>
  </tr>
  <tr>
    <td><b>Course library</b><br><img src="assets/screenshots/library.webp" alt="Course library: a single sidebar on the left, continue-learning cards and all courses on the right"></td>
    <td><b>Dark mode</b><br><img src="assets/screenshots/dark-mode.webp" alt="Workbench in dark mode"></td>
  </tr>
</table>

<sub>Screenshots marked v0.4.0 / v0.4.2 / v0.4.3 / v0.5.0 come from the UI screenshot tool's sample course (demo data); the rest are from the real v0.3.6 app. The course is a public Bilibili course (袁东申论领跑营, a Chinese civil-service essay course); all study materials were generated by CoursePilot.</sub>

## 🚀 Download

| Platform | Installer | Notes |
| --- | --- | --- |
| macOS (Apple Silicon / Intel) | [`.dmg`](https://github.com/wansui976/CoursePilot/releases/latest) | `aarch64` for Apple silicon, `x64` for Intel; ffmpeg, llama.cpp, sherpa-onnx, etc. bundled |
| Windows (x64) | [`.exe` / `.msi`](https://github.com/wansui976/CoursePilot/releases/latest) | Dependencies bundled; local Qwen3-ASR can use the GPU (Vulkan) |
| Android (arm64) | [`.apk`](https://github.com/wansui976/CoursePilot/releases/latest) | Local (SenseVoice / Qwen3-ASR) or cloud ASR; imports local videos and courses on cloud drives (Bilibili / web links download on desktop) |
| iOS / iPadOS | [`.ipa`](https://github.com/wansui976/CoursePilot/releases/latest) (unsigned) | Sideload it yourself; imports as above |

> [!NOTE]
> The installers aren't signed yet:
> - If macOS says the app "is damaged and can't be opened", run `xattr -cr /Applications/course-ai.app` and open it again.
> - If Windows SmartScreen warns you, click **More info → Run anyway**.
> - On Android, allow installing apps from unknown sources.
> - Sign the iOS / iPadOS IPA with your own Apple ID using AltStore, Sideloadly, or similar. iCloud sync isn't available on self-signed installs (cloud-drive sync still works).

### First run in three steps

1. **Create a course and import videos** — drag in local files or paste a Bilibili link (downloads need a cookies file uploaded in Settings). You can also batch-import a folder or a whole playlist, or import from a cloud drive.
2. **Add an LLM** — in **Settings → LLM**, add any OpenAI-compatible API key (DeepSeek works). That unlocks every AI feature. Without one, local transcription, slide extraction, and OCR still work offline.
3. **Let it process, then study** — skim the AI overview → read the notes and mind map → go through the transcript → ask questions → take the quiz and start spaced repetition.

<details>
<summary><b>Want better recognition?</b> (cloud ASR / OCR)</summary>

- **Speech recognition**: for Chinese lectures the local SenseVoice model is accurate enough (download it under **Settings → Speech Recognition → Local recognition**, 240 MB); for more accuracy pick Qwen3-ASR and add the course's terms as hotwords. On a computer, Qwen3-ASR runs on the GPU (Metal on Mac, Vulkan on Windows: NVIDIA, AMD and integrated graphics all work) and falls back to the CPU when no usable GPU is found. Models live in the app data folder by default; if drive C is short on space, change the model **Location** on the same page and the downloaded models move with it. To spare your computer or phone, or for very long lectures, set up Volcengine or Alibaba DashScope (see "Cloud services" below).
- **OCR**: the system OCR by default (Vision on macOS / iOS, ML Kit on Android, tesseract on Windows). On desktop, switching to PaddleOCR in **Settings → Slides / OCR** (30 MB download) reads Chinese slides much better; Alibaba Cloud OCR and the DeepSeek vision model are also available.

</details>

---

## 🧩 Features

### Import & processing

- **Course library** — organize videos into courses, with multi-level folders inside a course (drag to organize, colors, bulk move / delete, move across courses) and a folder tree in the sidebar; search titles, notes and transcripts in the current folder. Import local video or audio, Bilibili / YouTube / podcast links, or batch-import folders and playlists/collections.
- **Cloud drives** — import from any WebDAV drive (Jianguoyun, Synology, Nextcloud), Quark Drive (with a cookie), or Baidu / Aliyun through OpenList. Download to the device or stream; interrupted downloads resume on their own. A course out of order can be sorted by the lecture numbers in its titles.
- **Bilibili app cache** — point "Import a whole folder" at the Bilibili desktop client's cache or a phone's `download` folder; every part is listed in order and remuxed into an mp4 (no re-encoding) without touching the cache.
- **Background downloads** — Bilibili / web videos download in the background; closing the dialog or switching pages doesn't stop them. The processing queue shows percentage and speed and lets you cancel or retry. When Bilibili's CDN cuts the stream mid-download, it retries one quality step lower; if your login cookies have expired it says so, and re-importing cookies resumes the download.
- **Followed collections** — follow a playlist while importing it; new videos are imported and processed automatically (up to 3 per check, preferring built-in subtitles). Manage them under “Subscriptions” in the course menu.
- **Background queue** — every imported video runs through all steps automatically, with live progress. Pause anytime; retry just the failed step. After a batch download, at most two videos process at once.
- **Transcription** — local recognition (SenseVoice via sherpa-onnx; Qwen3-ASR via llama.cpp with GPU acceleration on computers and via sherpa-onnx on phones; VAD skips silence first) or cloud ASR (Volcengine, Alibaba). Local models download from mirrors with resume; repeated lines and silence hallucinations are cleaned up automatically. Lines that were cut mid-sentence by pauses are first re-split by meaning (the model only says where each line ends, so no words change), then an LLM cleans up filler words, typos, and swallowed syllables. "Re-split lines by meaning" is also in the transcript toolbar, and works for Bilibili and on-screen subtitles too. Cloud ASR resumes from checkpoints. If you edit a transcript, materials generated from the old version are marked outdated.
- **Slide extraction & OCR** — detects page turns by frame-difference ratio, captures the stable frame after animations, skips solid-color and transition frames, and crops black bars first. Batch OCR runs through the on-device OCR (system OCR or PaddleOCR), Alibaba Cloud OCR, or the DeepSeek vision model, in parallel with speech recognition.

### AI study materials

- **One-click generation** — chapters, overview, notes, quizzes, and mind maps, generated from the transcript plus slide text. All editable.
- **Quizzes** — five styles (Recall / Apply / Find the error / Tell apart / Reasoning — each Reasoning question tests one kind of thinking: compare, what if, diagnose, predict or missing evidence, named in the question header) and five question types (single, multiple, true/false, find-the-error, short answer). Choices are graded on click with per-option explanations; find-the-error and short answers are graded by the AI against the transcript. "New set" adds more, and quiz rules can be written in Settings (all courses) and the quiz panel (this course).
- **Mock exams** — from an exam on the countdown, or from the course knowledge page: draw a paper from the course's practice questions, spread across knowledge points with weak ones first. It's timed and nothing is marked until you hand it in; then you get a score, how it compares with last time, and every question with the time you spent on it. Wrong answers go to the mistake book, and past scores are kept.
- **Into your calendar** — "Export to calendar" on the exam countdown writes an .ics file with exam days (reminded the day before), how many lectures to watch each day, the review days before each exam, and how many flashcards are due each day for the next two weeks, split by course. It opens in Apple Calendar, Google Calendar or Outlook; export again to update it.
- **Hand in a photo of your working** — for short-answer and find-the-error questions, work it out on paper and tap "Photo" on a phone (or add, paste or drop an image on desktop). A model that can read images transcribes and grades it, and shows what it read from your photo; a blurry shot asks you to retake it instead of marking you wrong.
- **A lucky guess is not knowing it** — before answering, mark a question Sure, Unsure or Guess. Wrong answers and lucky guesses go into the mistake deck to come back in a few days; the dashboard compares how often "sure" was actually right, and each knowledge point's evidence lists its lucky guesses.
- **Knowledge points** — extracted from every video, with duplicates and synonyms merged into a course-wide list. Only true synonyms merge ("gradient descent" and "GD"), and the other names are kept as aliases that Q&A and search recognize; special cases such as "stochastic gradient descent" stay separate. Each point gets an explanation, AI Q&A, progress tracking, and a shortcut to add flashcards.
- **Learning order** — analysis also works out which points you need before others ("understand X before Y"), so the knowledge page can list them in learning order. An expanded point shows what it needs first and what it leads to, warns you to shore up a prerequisite that still has open mistakes or is fading, and the suggested next step follows the same route.
- **Full-text search** — searches transcripts and slide text across videos and jumps straight to the moment. Chinese search uses bigram tokenization weighted by rarity, so natural-language questions match too.
- **Semantic search** — optional embeddings (a local model on desktop, or a cloud embeddings API) find passages by meaning when the wording differs from the lecture's.
- **Review notes** — a whole course's notes regrouped by topic into chaptered review notes; every point links back to the moment in the video.
- **Subtitle translation** — your LLM translates subtitles into Chinese, English, Japanese or Korean, aligned line by line, with the previous lines as context and a per-course glossary; each line is then checked (untranslated, glossary term missed, too long to read in time) and only the lines that fail are sent back for a fix. After edits only the changed lines are re-translated.
- **Formulas** — slide OCR (DeepSeek vision), notes, summaries and quizzes write formulas as LaTeX, rendered with KaTeX.
- **Handouts** — each slide with the key points said during it (transcript excerpts without an LLM), grouped by chapter, one click from PDF.
- **Share images** — notes, mind maps and weekly study reports with the course and lecture title.
- **Export** — subtitles (SRT / VTT), notes, mind maps, and quizzes; translated subtitles and transcripts can also be exported bilingual, each line with its translation underneath.

### Notes & reading

- **Take a note** — press `N` while watching: the video pauses, the notes tab opens, and the current timestamp is inserted so you can keep typing.
- **Quote to notes** — select text in the transcript and choose “Quote to notes” to append it as a quote with that line's timestamp.
- **Images** — paste, drop, or pick from photos or files, or capture the current video frame (with a timestamped caption). Images sync with your notes and are embedded when exporting Markdown.
- **Formatting bar** — bold, italic, links, lists, and to-dos up top; strikethrough, inline code, quotes, code blocks, dividers, and tables under “More formatting”. Pasted Markdown is converted to formatting.
- **Version history** — notes are snapshotted after large edits and every 10 minutes; preview and restore any version. Deleting a big chunk at once triggers a warning.
- **Focus reading** — the study panel fills the workbench with the text centered while the video keeps playing. Press Esc to leave.
- **Typesetting** — notes, summaries, and review cards can use Song, Hei, Kai, or FangSong in small / standard / large sizes, with a capped line length and CJK spacing and punctuation tweaks.

### Q&A and the AI assistant

- **Ask the course** — single-video Q&A retrieves only the relevant context; course-level Q&A works across videos with two-stage reranking. Ask how two knowledge points relate and it follows the course's concept graph to the moments where they were taught side by side. Select transcript text to ask a follow-up. If retrieval finds nothing, the question is rewritten and retried.
- **AI assistant** — a floating button that operates the app for you: search Bilibili, create and manage courses, jump to videos, check progress and due reviews, analyze weak spots, and turn a conversation into notes. While you watch, it can read the transcript and slides around the current playback position. Changes to your data require a confirmation card first. Tool calls are explained in plain language and labeled running / succeeded / failed / cancelled. Conversations persist across restarts.

### Retention loop

- **Spaced repetition** — a built-in FSRS-6 scheduler with cards grouped by knowledge point; once you have enough reviews, train its parameters on your own memory in Settings (synced across devices). Before you rate a card you can see when each of the four ratings would schedule it. Highlight transcript text to make a cloze card.
- **Dashboard** — study heatmap, per-course completion, due-review badges, a continue-learning entry, and weak topics. Set a daily goal; desktop builds support native study reminders.

### Player

- **Floating player bar** — controls float over the video and collapse to a thin progress line; the progress bar is split at chapters and shows the time and chapter name on hover. Click the video to play/pause, double-click for full screen; controls and the cursor hide when the mouse rests.
- **Playback settings** — smart speed, silence skipping, black-bar cropping, and caption mode (original / bilingual / translated), size, and background (translucent / dark / outline only) all live in the gear menu.
- **Skip silence** — jumps over quiet gaps while the teacher writes on the board.
- **Smart speed** — adapts playback speed to information density and never drops below the speed you picked.
- **Clips** — mark a range with two clicks, attach a note, and jump back anytime.
- **Bilibili danmaku & comments** — fetched in the background and cached locally. Toggle the danmaku layer anytime; the comment panel keeps nested replies, avatars, and emotes.
- **Danmaku heat curve** — danmaku density above the progress bar with clickable peaks; opening and sign-off bursts are ignored.
- **Bilingual subtitles** — translated lectures switch between original, bilingual and translated captions.
- Hold the arrow keys to scrub, tap for ±5s; the subtitle overlay can be dragged and resized. Playback shortcuts can be remapped in Settings; assigning a key that's already taken swaps the two actions.

### Appearance

- Light, dark, or follow the system; choose a sky blue, purple, emerald, orange, or red accent, or pick your own on a color wheel.
- Navigation, the course list, and settings share one sidebar that collapses into an icon rail; tablets in portrait split the study area with notes pinned on the right.
- Chinese and English UI. The library tells you when a new version is out, and **Settings → About** can check for updates manually.

### Data & safety

- **Cross-device sync** — your own WebDAV drive (Jianguoyun, Nextcloud, Synology…) syncs courses, progress, notes, flashcards, transcripts and AI materials between Windows, Android, Mac and iOS; video files can optionally be uploaded. Apple CloudKit also syncs study records between Apple devices.
- **Local-network playback** — on the same Wi‑Fi, phones and tablets play videos stored on your computer over an encrypted connection, without uploading anything.
- **Backup & recycle bin** — one-click backup/restore of the whole database plus a daily automatic snapshot. Deleted items go to a recycle bin first and can be restored in bulk.
- **Token usage** — every LLM call is logged with token counts, cache-hit rate, and reasoning tokens.
- **One proxy setting** — in Settings → Network, follow the system proxy (including what Clash-style apps set as the system proxy, which a Mac app opened from the Dock could not see before), use none, or enter an http / socks5 proxy. AI requests, video downloads, Bilibili and cloud sync all use it; local, LAN and China-based sites connect directly by default, and "Test" shows what is reachable.

## ⚙️ The processing pipeline

```
Import → Extract audio → ASR → Transcript correction → Chapters → Overview → Notes → Quiz → Mind map
         ↘ Slide extraction → Batch OCR ↗
```

ASR and slide extraction run in parallel. Each step's progress shows in the processing queue, and any failed step can be rerun on its own.

## 🆚 How is this different from online "AI video summary" tools?

| | Online summarizers | CoursePilot |
| --- | --- | --- |
| Where your data lives | Their servers | Your device |
| Cost | Subscription | Free and open source; you pay only for your own API usage |
| Slides / board writing | Usually transcript only | Captures and OCRs slides for the AI |
| After you watch | A summary | Quizzes, knowledge points, FSRS repetition, and a dashboard |
| Local videos | Usually need uploading | Imported directly; can be processed fully offline |

## 🖥️ Platform support

| Capability | Desktop (macOS / Windows) | Mobile (iOS / Android) |
| --- | --- | --- |
| Audio extraction / slide capture | ffmpeg | Native AVFoundation / MediaMetadataRetriever |
| Local ASR | SenseVoice (sherpa-onnx) / Qwen3-ASR (llama.cpp, GPU-accelerated) | SenseVoice / Qwen3-ASR (sherpa-onnx); falls back to SenseVoice when memory is short |
| Background processing | — | Android foreground service with a progress notification; iOS keeps the screen awake, and from iOS 26 continues after you switch apps |
| Online video download | yt-dlp (background download queue) | Bilibili / web links download on desktop; courses on cloud drives import directly |
| Codecs the device can't decode | — | iOS transcodes AV1 to H.264 (dav1d + VideoToolbox) |
| Local OCR | PaddleOCR (PP-OCRv6, optional download) / Vision on macOS / tesseract | Vision on iOS / ML Kit on Android; cloud OCR also available (Alibaba / DeepSeek) |
| Key storage | macOS Keychain / Windows Credential Manager | System keychain |
| Cross-device sync | Cloud drive (WebDAV) across all four platforms; macOS can also use Apple CloudKit | Same; iOS can also use Apple CloudKit |
| Local-network playback | Shares videos with devices on the same Wi‑Fi and converts codecs they can't play to H.264 | Plays videos straight from the computer, or saves them to the device |

## 🔒 Where your data lives

- All study materials (database, transcripts, slide images, notes) are stored **on your own device**.
- Cloud ASR, LLM, and OCR calls use **your own API keys**. They're kept in the system keychain, can't be read back from the UI, and never pass through a third-party relay.
- With local transcription, slide extraction, and local OCR only, CoursePilot runs **fully offline**.
- Multi-device sync lives in **your own cloud drive** and never goes through a CoursePilot server; add a sync passphrase for **end-to-end encryption** and the drive provider only ever sees ciphertext. Local-network playback is encrypted and only between your own devices.

---

## 🛠️ Build from source

**Stack**: Tauri 2 · React 19 + TypeScript + Vite + Tailwind CSS · Rust + SQLite (sqlx) · ffmpeg / llama.cpp / sherpa-onnx / yt-dlp / tesseract · FSRS-6 (fsrs-rs)

You'll need Node.js 20+, pnpm, Rust stable, and Tauri's system prerequisites. On macOS, install the media tools first:

```bash
brew install ffmpeg llama.cpp tesseract yt-dlp
```

```bash
cd course-ai
pnpm install
pnpm tauri dev               # run in development
pnpm test                    # frontend tests
cd src-tauri && cargo test   # backend tests
```

Want to contribute? See [CONTRIBUTING.md](CONTRIBUTING.md) (in Chinese; PRs in English are welcome too).

```text
.
├── assets/screenshots/ # README screenshots
├── course-ai/          # Tauri app
│   ├── src/            # React frontend
│   └── src-tauri/      # Rust backend & desktop shell
└── website/            # Website (GitHub Pages)
```

## ☁️ Cloud services

<details>
<summary><b>Multi-device sync (Jianguoyun / Nextcloud / Synology and other WebDAV)</b></summary>

Open **Settings → Sync** and enter the same drive account and folder on every device, then turn on sync.

1. **Jianguoyun**: pick Jianguoyun as the service; the user name is your login email and the password is an **app password** (Jianguoyun web → Account → Security), not your login password.
2. **Nextcloud / Synology / Alist, etc.**: enter its WebDAV address, user name and password.
3. Test the connection, save, and turn sync on. Changes on a device usually go up within a minute or two, and the app syncs again whenever it comes back to the foreground.

**End-to-end encryption** (optional; best set up before the first sync): after saving the drive, click "Set sync passphrase…" under End-to-end encryption. From then on progress, notes, flashcards, transcripts and other sync data are encrypted on the device (ChaCha20-Poly1305, with the key wrapped by your passphrase through 600,000 rounds of PBKDF2) before upload, and so are video files uploaded afterwards. Other devices ask for the passphrase once in the same place and stop syncing until it's entered. Data uploaded before you turned it on is rewritten as ciphertext by each device on its next sync (video files excepted). It can't be turned off, and a forgotten passphrase can't be recovered: devices that already have it keep syncing, while a new device has to start over in an empty folder. Every device needs a version that supports encryption.

Video files aren't uploaded by default. To watch on another device, turn on "Upload video files" on the computer that has them — videos take a lot of space and traffic (Jianguoyun's free plan uploads only 1 GB a month, so Nextcloud, Synology or a large drive mounted through OpenList suit whole courses better) — or turn on local-network playback so phones on the same Wi‑Fi play straight from the computer.

</details>

<details>
<summary><b>Importing from a cloud drive (OpenList for Baidu / Aliyun, Quark Drive)</b></summary>

On a course page, choose **Import → Import from a cloud drive**, add a drive, browse its folders and tick the videos.

- **Jianguoyun, Nextcloud, Synology**: enter the WebDAV address and account; the drive you use for sync shows up automatically.
- **Baidu Netdisk, Aliyun Drive, 115**: install [OpenList Desktop](https://github.com/OpenListTeam/OpenList-Desktop/releases) on your computer, add the storage (get the refresh token at [api.oplist.org](https://api.oplist.org/) with OpenList's parameters), set its "WebDAV policy" to "Local proxy", tick "WebDAV read" for the user, then use `http://127.0.0.1:5244/dav/` here (the computer's LAN IP on a phone). The dialog has the same five-step guide.
- **Quark Drive**: sign in at pan.quark.cn in a browser → F12 → Network → reload, and paste the whole Cookie header of any request. The cookie expires after a while; copy it again then.

Download speed for non-members is limited by the drive (Quark measured about 50 KB/s; Baidu and Aliyun also throttle third-party apps).

</details>

<details>
<summary><b>DeepSeek (LLM)</b></summary>

1. Sign up at [DeepSeek Platform](https://platform.deepseek.com/), create an API key, and top up if needed.
2. In **Settings → LLM**, create an OpenAI-compatible profile:
   - **Base URL**: `https://api.deepseek.com`
   - **API Key**: your DeepSeek key
   - **Model**: the model you want

Any other OpenAI-compatible service is set up the same way.

</details>

<details>
<summary><b>Volcengine (speech recognition)</b></summary>

Enable [audio file recognition (large model)](https://console.volcengine.com/speech/service/10012) in the Volcengine console, then enter the App ID and Access Token in **Settings → Speech Recognition**.

</details>

<details>
<summary><b>Alibaba Cloud Model Studio / DashScope (speech recognition)</b></summary>

Android and iOS use this backend by default. On desktop, choose "Alibaba Cloud DashScope file transcription" under **Settings → Speech Recognition → ASR backend**.

1. Sign in to the [Alibaba Cloud Model Studio (Bailian) console](https://bailian.console.aliyun.com/) and enable the speech-recognition models (new accounts usually get a free quota).
2. Create a **Model Studio API key** (starts with `sk-`). This is not the AccessKey ID/Secret used by Alibaba Cloud OCR.
3. In **Settings → Speech Recognition**:
   - **ASR backend**: Alibaba Cloud DashScope file transcription
   - **Model**: `qwen3-asr-flash-filetrans` (default, good Chinese accuracy), `fun-asr` (word-level timestamps, multilingual), or `paraformer-v2` (older and stable)
   - Paste the API key and click **Save Bailian API Key**.
4. Import a video. Once the processing queue shows "Transcribing with Alibaba Cloud …", the path works.

**How it works**: the desktop app extracts 16 kHz mono WAV, converts it to 32 kbps MP3, and mobile exports M4A (AAC). Audio is first uploaded to Model Studio's temporary storage (deleted after 48 hours) and the `oss://` address is handed to the recognition API, so you don't need your own OSS bucket; the app polls the async task and downloads the JSON result. The whole track is submitted at once, so a retry starts over (unlike Volcengine's per-chunk resume). Audio is uploaded to Alibaba Cloud — choose local recognition if you need fully offline processing.

**Limits**: temporary storage takes files up to 1 GB (about 70 hours of the desktop's 32 kbps audio, still over ten hours of a phone's export) and the recognition API accepts up to 12 hours, so ordinary lectures never hit a limit. Before v0.3.9 the whole audio was inlined as base64 in the request and hit the 28,000,000-character JSON string limit — about 87 minutes on desktop and barely 20 on a phone; the app still falls back to that when the temporary-storage upload fails and the audio is small. Polling runs every 3 seconds for up to 60 minutes. Billing is by transcribed duration on your own Alibaba Cloud account.

**Troubleshooting**:

| Symptom | Cause / fix |
| --- | --- |
| `InvalidApiKey`, HTTP 401 | The key is wrong, has leading/trailing spaces, or belongs to another Alibaba Cloud product. |
| `Model not exist`, HTTP 400 | Wrong model name, or the model is not enabled for this account/region. |
| `SUCCESS_WITH_NO_VALID_FRAGMENT` | No speech was detected (music-only or silent audio); the key is fine. |
| Stuck in `PENDING` or times out after 30 minutes | The audio is long or queued; retry later, or switch to `paraformer-v2`. |
| Upload is slow | The whole track is uploaded to Alibaba Cloud's temporary storage first; slow networks make long lectures slow. Use local recognition instead. |

> Tested on 2026-10-26 (Beijing region): all three models worked with base64 data URIs, MP3 and M4A were accepted, a bad key returned 401, an unknown model returned 400, and silence returned `SUCCESS_WITH_NO_VALID_FRAGMENT`. Full record: [`course-ai/tools/aliyun-asr/availability-2026-10-26.md`](course-ai/tools/aliyun-asr/availability-2026-10-26.md).

</details>

<details>
<summary><b>DeepSeek vision (OCR)</b></summary>

In **Settings → Slides / OCR**, choose "DeepSeek Vision (AI)" and fill in the Base URL (default `https://api.deepseek.com`), the model (default `deepseek-flash`), and an API key. This key is stored separately from your LLM profile keys.

</details>

<details>
<summary><b>Alibaba Cloud OCR</b></summary>

1. Enable the service in the [OCR console](https://ocr.console.aliyun.com/overview) (new accounts usually get a free quota).
2. Create an AccessKey on the [AccessKey page](https://ram.console.aliyun.com/profile/access-keys). The secret is shown only once, so save it. For safety, create a sub-user in the [RAM console](https://ram.console.aliyun.com/users) with only `AliyunOCRFullAccess`.
3. In **Settings → Slides / OCR**, switch to "Alibaba Cloud OCR", enter the credentials, and save.

</details>

## ❓ FAQ

- **AI features are greyed out?** Add an API key in **Settings → LLM** first. Chapters, summaries, notes, and Q&A all depend on it.
- **Does Q&A need embeddings?** No. Q&A selects relevant transcript passages and sends them to the LLM, and transcript search is local keyword matching, so there's nothing extra to configure.
- **Can Alibaba OCR and DashScope ASR share credentials?** No. OCR uses an AccessKey ID/Secret, while DashScope uses an API key; API keys are also region-specific.
- **DashScope says "no speech detected"?** The endpoint and key are fine; the audio simply has no human speech (music-only, silent, or a broken track). Use built-in subtitles or local recognition for those.
- **"Endpoint not found" (HTTP 404) when connecting a model?** The base URL normally ends at `/v1`. A full endpoint pasted in (`…/v1/chat/completions`, `…/models`) is cut back automatically, and so is Gemini's OpenAI-compatible `/v1beta/openai`; if it still fails, check the model name.
- **"Request too large" (HTTP 413)?** The provider or a proxy in between caps the size of a single request. Send fewer images, or use a provider with a higher limit.
- **AI stopped working after restoring a backup?** API keys live in the system keychain, not in backups, so re-enter them after restoring.

## 🤝 Contributing & support

- If CoursePilot helps you, a ⭐ star is the most direct way to support the project.
- You can also buy me a coffee ☕ on [Afdian](https://afdian.com/a/wansui976) to support further development.
- Bug reports and feature ideas are welcome in [Issues](https://github.com/wansui976/CoursePilot/issues), and so are PRs.

[![Star History Chart](https://api.star-history.com/svg?repos=wansui976/CoursePilot&type=Date)](https://star-history.com/#wansui976/CoursePilot&Date)

## License

[MIT](./LICENSE)
