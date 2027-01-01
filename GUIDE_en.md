# CoursePilot guide

[← Back to README](README_en.md) · [中文](GUIDE.md)

- [Features](#features)
- [Better recognition](#better-recognition)
- [The processing pipeline](#the-processing-pipeline)
- [Platform support](#platform-support)
- [Where your data lives](#where-your-data-lives)
- [Cloud services](#cloud-services)
- [FAQ](#faq)
- [Build from source](#build-from-source)

## Features

### Import & processing

- **Course library** — organize videos into courses, with multi-level folders inside a course (drag to organize, colors, bulk move / delete, move across courses) and a folder tree in the sidebar; search titles, notes and transcripts in the current folder. Import local video or audio, Bilibili / YouTube / podcast links, or batch-import folders and playlists/collections.
- **Cloud drives** — import from any WebDAV drive (Jianguoyun, Synology, Nextcloud), Quark Drive (with a cookie), or Baidu / Aliyun through OpenList. Download to the device or stream; interrupted downloads resume on their own. A course out of order can be sorted by the lecture numbers in its titles.
- **Bilibili app cache** — point "Import a whole folder" at the Bilibili desktop client's cache or a phone's `download` folder; every part is listed in order and remuxed into an mp4 (no re-encoding) without touching the cache.
- **Bilibili without downloading** — choose "Study on Bilibili" in the import menu, paste a link and press "Import", or pick "Subtitles only" when importing a link, collection or favorites folder, following a collection, or asking the assistant to import. Bilibili's own subtitles become chapters, a summary, notes, a mind map and quizzes; chapters the uploader already marked are used as they are, even without an AI model. A video with many parts can be imported in one go, and a link that carries a time opens at that moment. The video streams right in the app: the transcript follows along, timestamps jump to that moment, and after you scan in with a Bilibili account you get 1080P, with a quality choice in the playback settings (until you pick one, phones on mobile data start at 480P). Phones play it too, and can import and follow Bilibili collections (iPhones need iOS 17.1 or later; if it can't play, the Bilibili app opens at the same moment), and "Keep offline" saves a lecture on the phone so it plays without a network. No subtitles on Bilibili? With speech recognition set up, only the sound is fetched (about 30 MB per hour) and transcribed, on phones too, or you can use your own file (SRT / VTT / ASS / Bilibili JSON). Screenshots work without the video, and on a computer slides are extracted too: page changes are found in a small copy of the picture, then each page is captured in full quality (1080P when logged in, 480P otherwise).
- **Background downloads** — Bilibili / web videos download in the background; closing the dialog or switching pages doesn't stop them. The processing queue shows percentage and speed and lets you cancel or retry. When Bilibili's CDN cuts the stream mid-download, it retries one quality step lower; if your login cookies have expired it says so, and re-importing cookies resumes the download.
- **Followed collections** — follow a playlist while importing it; new videos are imported and processed automatically (up to 3 per check, preferring built-in subtitles). Phones follow Bilibili collections too, using subtitles only. Manage them under “Subscriptions” in the course menu.
- **Textbooks** — import a PDF, Word (.docx) or EPUB book and split it into lectures by chapter, section or page count. Each one gets chapters, notes and quizzes like a video does, with sources cited as pages that open when clicked. Scans go through OCR, formulas are kept, and a vision model can describe the figures. Convert mobi / azw3 to .epub first; DRM-protected e-books can't be read.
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

- **Floating player bar** — controls float over the video and collapse to a thin progress line; the progress bar is split at chapters and shows the time and chapter name on hover. Click the video to play/pause, double-click for full screen; controls and the cursor hide when the mouse rests. On phones and tablets, tap the video to show or hide the controls, double-tap the middle to play/pause (the left or right side skips 10 s), and use the full-screen button at the bottom right; on Android, full screen turns landscape videos sideways. The caption switch is remembered across videos.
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
- **Diagnostics** — when something goes wrong, Settings → About → Diagnostics puts the version, system, a summary of your settings, failed steps and recent log lines into one text you can read through, then copy or save to send to the developer. Names of courses, videos and files, file locations, your own server addresses, accounts and keys are removed. The log stays on your device and is never uploaded.
- **Token usage** — every LLM call is logged with token counts, cache-hit rate, and reasoning tokens.
- **One proxy setting** — in Settings → Network, follow the system proxy (including what Clash-style apps set as the system proxy, which a Mac app opened from the Dock could not see before), use none, or enter an http / socks5 proxy. AI requests, video downloads, Bilibili and cloud sync all use it; local, LAN and China-based sites connect directly by default, and "Test" shows what is reachable.

## Better recognition

- **Speech recognition**: for Chinese lectures the local SenseVoice model is accurate enough (download it under **Settings → Speech Recognition → Local recognition**, 240 MB); for more accuracy pick Qwen3-ASR and add the course's terms as hotwords. On a computer, Qwen3-ASR runs on the GPU (Metal on Mac, Vulkan on Windows: NVIDIA, AMD and integrated graphics all work) and falls back to the CPU when no usable GPU is found. Models live in the app data folder by default; if drive C is short on space, change the model **Location** on the same page and the downloaded models move with it. To spare your computer or phone, or for very long lectures, set up Volcengine or Alibaba DashScope (see "Cloud services" below).
- **OCR**: the system OCR by default (Vision on macOS / iOS, ML Kit on Android, tesseract on Windows). On desktop, switching to PaddleOCR in **Settings → Slides / OCR** (30 MB download) reads Chinese slides much better; Alibaba Cloud OCR and the DeepSeek vision model are also available.

## The processing pipeline

```
Import → Extract audio → ASR → Transcript correction → Chapters → Overview → Notes → Quiz → Mind map
         ↘ Slide extraction → Batch OCR ↗
```

ASR and slide extraction run in parallel. Each step's progress shows in the processing queue, and any failed step can be rerun on its own.

## Platform support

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

## Where your data lives

- All study materials (database, transcripts, slide images, notes) are stored **on your own device**.
- Cloud ASR, LLM, and OCR calls use **your own API keys**. They're kept in the system keychain, can't be read back from the UI, and never pass through a third-party relay.
- With local transcription, slide extraction, and local OCR only, CoursePilot runs **fully offline**.
- Multi-device sync lives in **your own cloud drive** and never goes through a CoursePilot server; add a sync passphrase for **end-to-end encryption** and the drive provider only ever sees ciphertext. Local-network playback is encrypted and only between your own devices.

---

## Cloud services

### Multi-device sync (Jianguoyun / Nextcloud / Synology and other WebDAV)

Open **Settings → Sync** and enter the same drive account and folder on every device, then turn on sync.

1. **Jianguoyun**: pick Jianguoyun as the service; the user name is your login email and the password is an **app password** (Jianguoyun web → Account → Security), not your login password.
2. **Nextcloud / Synology / Alist, etc.**: enter its WebDAV address, user name and password.
3. Test the connection, save, and turn sync on. Changes on a device usually go up within a minute or two, and the app syncs again whenever it comes back to the foreground.

Once sync is on, a "Sync" button shows when the last sync happened: at the bottom of the sidebar on a computer, under the Library title on phones and upright tablets. Click it to sync right away without opening Settings.

**End-to-end encryption** (optional; best set up before the first sync): after saving the drive, click "Set sync passphrase…" under End-to-end encryption. From then on progress, notes, flashcards, transcripts and other sync data are encrypted on the device (ChaCha20-Poly1305, with the key wrapped by your passphrase through 600,000 rounds of PBKDF2) before upload, and so are video files uploaded afterwards. Other devices ask for the passphrase once in the same place and stop syncing until it's entered. Data uploaded before you turned it on is rewritten as ciphertext by each device on its next sync (video files excepted). It can't be turned off, and a forgotten passphrase can't be recovered: devices that already have it keep syncing, while a new device has to start over in an empty folder. Every device needs a version that supports encryption.

**AI model settings** aren't synced by default. To set them up once and use them everywhere, turn on end-to-end encryption, then turn on "Sync AI model settings" on each device: models, addresses, API keys and the default model sync together, including later edits and deletions. API keys are only ever stored encrypted on the drive. Models that only work on one computer (the built-in local model, a local Ollama) aren't synced, and accounts you sign in to, such as ChatGPT or WorkBuddy, need signing in on each device.

Video files aren't uploaded by default. To watch on another device, turn on "Upload video files" on the computer that has them — videos take a lot of space and traffic (Jianguoyun's free plan uploads only 1 GB a month, so Nextcloud, Synology or a large drive mounted through OpenList suit whole courses better) — or turn on local-network playback so phones on the same Wi‑Fi play straight from the computer.

### Importing from a cloud drive (OpenList for Baidu / Aliyun, Quark Drive)

On a course page, choose **Import → Import from a cloud drive**, add a drive, browse its folders and tick the videos.

- **Jianguoyun, Nextcloud, Synology**: enter the WebDAV address and account; the drive you use for sync shows up automatically.
- **Baidu Netdisk, Aliyun Drive, 115**: install [OpenList Desktop](https://github.com/OpenListTeam/OpenList-Desktop/releases) on your computer, add the storage (get the refresh token at [api.oplist.org](https://api.oplist.org/) with OpenList's parameters), set its "WebDAV policy" to "Local proxy", tick "WebDAV read" for the user, then use `http://127.0.0.1:5244/dav/` here (the computer's LAN IP on a phone). The dialog has the same five-step guide.
- **Quark Drive**: sign in at pan.quark.cn in a browser → F12 → Network → reload, and paste the whole Cookie header of any request. The cookie expires after a while; copy it again then.

Download speed for non-members is limited by the drive (Quark measured about 50 KB/s; Baidu and Aliyun also throttle third-party apps).

### LLMs (DeepSeek / Anthropic / Gemini / Ollama / Azure and more)

Open **Settings → LLM**, click **Add model** and pick a provider: DeepSeek, Anthropic, Gemini, Ollama (local), Azure OpenAI, OpenRouter, Kimi, GLM, Qwen and SiliconFlow come as presets with the address and protocol filled in. For anything else, paste the API URL to add a custom OpenAI-compatible model.

1. Enter the provider's API key (local services such as Ollama don't need one).
2. Type a model name or pick one from the list, which shows each model's context length and price.
3. Click **Test**, then **Save**. The dot at the start of a row marks the default model, used for chapters, notes, quizzes and the AI assistant; the assistant can switch models for a conversation.

For DeepSeek: create an API key at [DeepSeek Platform](https://platform.deepseek.com/) (top up if needed), choose **DeepSeek** when adding a model, paste the key, pick a model and save.

### Volcengine (speech recognition)

Enable [audio file recognition (large model)](https://console.volcengine.com/speech/service/10012) in the Volcengine console, then enter the App ID and Access Token in **Settings → Speech Recognition**.

### Alibaba Cloud Model Studio / DashScope (speech recognition)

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

### DeepSeek vision (OCR)

In **Settings → Slides / OCR**, choose "DeepSeek Vision (AI)" and fill in the Base URL (default `https://api.deepseek.com`), the model (default `deepseek-flash`), and an API key. This key is stored separately from your LLM profile keys.

### Alibaba Cloud OCR

1. Enable the service in the [OCR console](https://ocr.console.aliyun.com/overview) (new accounts usually get a free quota).
2. Create an AccessKey on the [AccessKey page](https://ram.console.aliyun.com/profile/access-keys). The secret is shown only once, so save it. For safety, create a sub-user in the [RAM console](https://ram.console.aliyun.com/users) with only `AliyunOCRFullAccess`.
3. In **Settings → Slides / OCR**, switch to "Alibaba Cloud OCR", enter the credentials, and save.

## FAQ

- **AI features are greyed out?** Add an API key in **Settings → LLM** first. Chapters, summaries, notes, and Q&A all depend on it.
- **Does Q&A need embeddings?** No. Q&A selects relevant transcript passages and sends them to the LLM, and transcript search is local keyword matching, so there's nothing extra to configure.
- **Can Alibaba OCR and DashScope ASR share credentials?** No. OCR uses an AccessKey ID/Secret, while DashScope uses an API key; API keys are also region-specific.
- **DashScope says "no speech detected"?** The endpoint and key are fine; the audio simply has no human speech (music-only, silent, or a broken track). Use built-in subtitles or local recognition for those.
- **"Endpoint not found" (HTTP 404) when connecting a model?** The base URL normally ends at `/v1`. A full endpoint pasted in (`…/v1/chat/completions`, `…/models`) is cut back automatically, and so is Gemini's OpenAI-compatible `/v1beta/openai`; if it still fails, check the model name.
- **"Request too large" (HTTP 413)?** The provider or a proxy in between caps the size of a single request. Send fewer images, or use a provider with a higher limit.
- **AI stopped working after restoring a backup?** Exported backups never include credentials (API keys, cloud-drive passwords, Chaoxing login, the sync encryption key). Restoring on the same device keeps the ones already saved there; on a new device, re-enter them in Settings (multi-device sync will ask for the sync password again).

## Build from source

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
├── website/            # Website (GitHub Pages)
├── GUIDE_en.md         # This guide
└── README_en.md
```
