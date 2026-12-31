# Third-party notices

## Symplex 0.60.1

- Project: Symplex, exact symbolic mathematics for Rust
- Source: https://github.com/cgorski/symplex
- Crate: https://crates.io/crates/symplex/0.60.1
- License: MIT OR Apache-2.0
- Usage: Course AI general-purpose symbolic mathematics backend
- Version policy: exact version pin; review upstream changes and run the full golden corpus before upgrading
- Local changes: Course AI uses an adapter and does not modify the upstream crate

The corresponding upstream license texts are included in:
- course-ai/src-tauri/licenses/symplex/LICENSE-MIT
- course-ai/src-tauri/licenses/symplex/LICENSE-APACHE

The Symplex package metadata specifies Rust 1.93.0 or newer. Its API is pre-1.0 and is kept behind the Course AI Math IR/backend boundary.

## fsrs-rs (crate `fsrs`) 7.0.0

- Project: FSRS-rs, the Free Spaced Repetition Scheduler for Rust (scheduler and optimizer)
- Source: https://github.com/open-spaced-repetition/fsrs-rs
- Crate: https://crates.io/crates/fsrs/7.0.0
- License: BSD-3-Clause
- Usage: Course AI review scheduling (FSRS-6 parameters) and training parameters from the user's own review history (`commands/srs_model.rs`, `commands/srs_params.rs`)
- Local changes: none; Course AI calls the published crate

The upstream license text is included in:
- course-ai/src-tauri/licenses/fsrs-rs/LICENSE

## MathLive 0.111.4

- Project: MathLive, a web component for math input
- Source: https://github.com/arnog/mathlive
- Package: https://www.npmjs.com/package/mathlive/v/0.111.4
- License: MIT
- Usage: Course AI formula input box and on-screen math keyboard for fill-in-the-blank answers (`src/ui/MathField.tsx`), loaded only when the formula input is turned on
- Local changes: none; Course AI imports the published package, turns off its font and sound loading (the KaTeX fonts already bundled are used) and styles it with Course AI design tokens

The upstream license text is included in the published package as `node_modules/mathlive/LICENSE.txt` and is reproduced in:
- course-ai/src-tauri/licenses/mathlive/LICENSE.txt

## perfect-freehand 1.2.3

- Project: perfect-freehand, pressure-sensitive freehand stroke outlines
- Source: https://github.com/steveruizok/perfect-freehand
- Package: https://www.npmjs.com/package/perfect-freehand/v/1.2.3
- License: MIT
- Usage: Course AI turns pen points into stroke outlines with it for handwriting on slides (`src/lib/ink.ts`)
- Local changes: none; Course AI imports the published package

The upstream license text is included in the published package as `node_modules/perfect-freehand/LICENSE` and is reproduced in:
- course-ai/src-tauri/licenses/perfect-freehand/LICENSE

## Shaka Player 5.4.0

- Project: Shaka Player, a JavaScript library for adaptive streaming with Media Source Extensions
- Source: https://github.com/shaka-project/shaka-player
- Package: https://www.npmjs.com/package/shaka-player/v/5.4.0
- License: Apache-2.0
- Usage: Course AI joins the separate video and audio tracks of an online Bilibili lecture with it, so the lecture plays in the app's own player with a quality choice (`src/features/player/useStreamSource.ts`), loaded the first time such a lecture is played
- Local changes: none; Course AI imports the published DASH build (`dist/shaka-player.dash-es2021.js`), installs only its MediaSource and MediaCapabilities polyfills and reads the data through the app's own backend

The upstream license text is included in the published package as `node_modules/shaka-player/LICENSE` and is reproduced in:
- course-ai/src-tauri/licenses/shaka-player/LICENSE

## Pyodide 314.0.8

- Project: Pyodide, CPython compiled to WebAssembly
- Source: https://github.com/pyodide/pyodide (tag 314.0.8)
- Package: https://www.npmjs.com/package/pyodide/v/314.0.8
- License: MPL-2.0. It contains CPython 3.14 and its standard library (PSF License Agreement); the corresponding sources are at the links above and at https://github.com/python/cpython
- Usage: runs the Python code blocks in notes and assistant answers inside a window that has no permissions (`src-tauri/src/code_runner/`). Not shipped in the installer: the published npm package is downloaded on first use, checked against a pinned SHA-256, and five of its files are kept
- Local changes: none; the files are used as published

The upstream license text is included in:
- course-ai/src-tauri/licenses/pyodide/LICENSE

## Python packages for running code (NumPy, pandas, Matplotlib and what they need)

- Source of the files: the WebAssembly builds published with Pyodide 314.0.8 (https://github.com/pyodide/pyodide-recipes), served by jsDelivr
- Usage: Python code blocks can import them (`src-tauri/src/code_runner/packages.rs`). Not shipped in the installer: each wheel is downloaded only when a code block needs it and the user agrees, and is checked against a pinned SHA-256
- Local changes: none; the files are used as published

| Package | License | Source | License text in `course-ai/src-tauri/licenses/<package>/` |
| --- | --- | --- | --- |
| numpy 2.4.6 | BSD-3-Clause | https://github.com/numpy/numpy | LICENSE.txt |
| pandas 3.0.2 | BSD-3-Clause | https://github.com/pandas-dev/pandas | LICENSE |
| matplotlib 3.10.8 | Matplotlib License (PSF-based); its bundled DejaVu and STIX fonts have their own licenses | https://github.com/matplotlib/matplotlib | LICENSE, LICENSE_DEJAVU, LICENSE_STIX |
| contourpy 1.3.3 | BSD-3-Clause | https://github.com/contourpy/contourpy | LICENSE |
| cycler 0.12.1 | BSD-3-Clause | https://github.com/matplotlib/cycler | LICENSE |
| fonttools 4.62.1 | MIT | https://github.com/fonttools/fonttools | LICENSE, LICENSE.external |
| kiwisolver 1.5.0 | BSD-3-Clause | https://github.com/nucleic/kiwi | LICENSE |
| packaging 26.1 | Apache-2.0 OR BSD-2-Clause | https://github.com/pypa/packaging | LICENSE, LICENSE.APACHE, LICENSE.BSD |
| pillow 12.2.0 | MIT-CMU | https://github.com/python-pillow/Pillow | LICENSE |
| pyparsing 3.3.2 | MIT | https://github.com/pyparsing/pyparsing | LICENSE |
| python-dateutil 2.9.0.post0 | Apache-2.0 AND BSD-3-Clause | https://github.com/dateutil/dateutil | LICENSE |
| pytz 2026.1.post1 | MIT | https://github.com/stub42/pytz | LICENSE.txt |
| six 1.17.0 | MIT | https://github.com/benjaminp/six | LICENSE |

## sql.js 1.17.0

- Project: sql.js, SQLite compiled to WebAssembly
- Source: https://github.com/sql-js/sql.js (tag v1.17.0); SQLite itself is in the public domain (https://www.sqlite.org/copyright.html)
- Package: https://www.npmjs.com/package/sql.js/v/1.17.0
- License: MIT
- Usage: runs the SQL code blocks in notes, assistant answers and the Code tab inside a window that has no permissions. The published `dist/sql-wasm-browser.js` and `dist/sql-wasm-browser.wasm` are kept in `src-tauri/src/code_runner/web/sqlite/` and ship with the desktop app
- Local changes: none to the files (renamed to `sql-wasm.js` and `sql-wasm.wasm`)

The upstream license text is included in:
- course-ai/src-tauri/licenses/sql.js/LICENSE

## tar 0.4.46

- Project: tar, a library to read and write TAR archives
- Source: https://github.com/alexcrichton/tar-rs
- Crate: https://crates.io/crates/tar/0.4.46
- License: MIT OR Apache-2.0
- Usage: unpacking the downloaded Pyodide package (`code_runner/python.rs`). The crate was already in the build as a dependency of other crates.
- Local changes: none; Course AI calls the published crate

The upstream license texts are included in:
- course-ai/src-tauri/licenses/tar/LICENSE-MIT
- course-ai/src-tauri/licenses/tar/LICENSE-APACHE

## pdf.js (pdfjs-dist) 6.5.438

- Project: PDF.js, a PDF reader in JavaScript
- Source: https://github.com/mozilla/pdf.js
- Package: https://www.npmjs.com/package/pdfjs-dist/v/6.5.438
- License: Apache-2.0. The data files and decoders shipped with it carry their own licenses: CMaps (Adobe, BSD-3-Clause), standard fonts (Foxit, BSD-3-Clause; Liberation Sans, GPL-2.0 with the font embedding exception, shipped unmodified as separate font files), JBIG2 decoder (PDFium, BSD-3-Clause), OpenJPEG decoder (BSD-2-Clause), qcms (MIT)
- Usage: Course AI textbook import reads the text and outline of a PDF and draws its pages in the reader (`src/lib/pdfText.ts`, `src/lib/pdfDocument.ts`, `features/workspace/DocumentStage.tsx`). Loaded only when a PDF is opened. The build copies `cmaps`, `standard_fonts`, `wasm` and `iccs` into `dist/pdfjs/` (the QuickJS files for PDF scripts are left out).
- Local changes: none; Course AI imports the published package

The upstream license texts are included in the published package and are reproduced in:
- course-ai/src-tauri/licenses/pdfjs-dist/LICENSE
- course-ai/src-tauri/licenses/pdfjs-dist/cmaps-LICENSE
- course-ai/src-tauri/licenses/pdfjs-dist/standard_fonts-LICENSE_FOXIT
- course-ai/src-tauri/licenses/pdfjs-dist/standard_fonts-LICENSE_LIBERATION
- course-ai/src-tauri/licenses/pdfjs-dist/wasm-LICENSE_JBIG2, wasm-LICENSE_PDFJS_JBIG2
- course-ai/src-tauri/licenses/pdfjs-dist/wasm-LICENSE_OPENJPEG, wasm-LICENSE_PDFJS_OPENJPEG
- course-ai/src-tauri/licenses/pdfjs-dist/wasm-LICENSE_QCMS, wasm-LICENSE_PDFJS_QCMS

## ring 0.17.14

- Project: ring, safe and fast cryptography for Rust
- Source: https://github.com/briansmith/ring
- Crate: https://crates.io/crates/ring/0.17.14
- License: Apache-2.0 AND ISC (parts sourced from BoringSSL under Apache-2.0 or ISC; the license of each file is at its top)
- Usage: end-to-end encryption of cloud sync (ChaCha20-Poly1305, PBKDF2-HMAC-SHA256, HMAC-SHA256; `sync/crypt.rs`, `sync/e2ee.rs`). The same crate was already in the build as a dependency of rustls.
- Local changes: none; Course AI calls the published crate

The upstream license texts are included in:
- course-ai/src-tauri/licenses/ring/LICENSE
- course-ai/src-tauri/licenses/ring/LICENSE-BoringSSL
- course-ai/src-tauri/licenses/ring/LICENSE-other-bits

## zip 9.1.2

- Project: zip, a library to read and write ZIP archives
- Source: https://github.com/zip-rs/zip2
- Crate: https://crates.io/crates/zip/9.1.2
- License: MIT
- Usage: reading imported PowerPoint (.pptx), Word (.docx) and e-book (.epub) files, which are ZIP packages (`pipeline/pptx.rs`, `pipeline/document.rs`, `pipeline/epub.rs`). Only the deflate decoder is enabled. The crate was already in the build as a dependency of other crates.
- Local changes: none; Course AI calls the published crate

The upstream license text is included in:
- course-ai/src-tauri/licenses/zip/LICENSE

## quick-xml 0.39.4

- Project: quick-xml, a high performance XML reader and writer
- Source: https://github.com/tafia/quick-xml
- Crate: https://crates.io/crates/quick-xml/0.39.4
- License: MIT
- Usage: reading the XML inside imported PowerPoint (.pptx), Word (.docx) and e-book (.epub) files (`pipeline/pptx.rs`, `pipeline/document.rs`, `pipeline/xhtml.rs`). The crate was already in the build as a dependency of other crates.
- Local changes: none; Course AI calls the published crate

The upstream license text is included in:
- course-ai/src-tauri/licenses/quick-xml/LICENSE-MIT.md

## regex 1.12.3

- Project: regex, regular expressions for Rust
- Source: https://github.com/rust-lang/regex
- Crate: https://crates.io/crates/regex/1.12.3
- License: MIT OR Apache-2.0 (used under MIT)
- Usage: removing keys, addresses, file paths and names from the local log and the diagnostics text (`diagnostics/redact.rs`). The crate was already in the build as a dependency of other crates.
- Local changes: none; Course AI calls the published crate

The upstream license text is included in:
- course-ai/src-tauri/licenses/regex/LICENSE-MIT

## md-5 0.10.6

- Project: md-5, the MD5 hash function from RustCrypto
- Source: https://github.com/RustCrypto/hashes
- Crate: https://crates.io/crates/md-5/0.10.6
- License: MIT OR Apache-2.0
- Usage: the MD5 signature on requests to the unofficial Qoder credits channel (`llm/qoder.rs`). Not used for anything security-sensitive.
- Local changes: none; Course AI calls the published crate

The upstream license texts are included in:
- course-ai/src-tauri/licenses/md-5/LICENSE-MIT
- course-ai/src-tauri/licenses/md-5/LICENSE-APACHE

## rsa 0.9.10

- Project: RSA, a pure Rust RSA implementation from RustCrypto
- Source: https://github.com/RustCrypto/RSA
- Crate: https://crates.io/crates/rsa/0.9.10
- License: MIT OR Apache-2.0
- Usage: encrypting the per-request temporary key (PKCS#1 v1.5) for the unofficial Qoder credits channel (`llm/qoder.rs`).
- Local changes: none; Course AI calls the published crate

The upstream license texts are included in:
- course-ai/src-tauri/licenses/rsa/LICENSE-MIT
- course-ai/src-tauri/licenses/rsa/LICENSE-APACHE

## rand 0.8.6

- Project: Rand, random number generators for Rust
- Source: https://github.com/rust-random/rand
- Crate: https://crates.io/crates/rand/0.8.6
- License: MIT OR Apache-2.0
- Usage: the operating-system random source (`OsRng`) for RSA encryption padding in the unofficial Qoder credits channel (`llm/qoder.rs`). The crate was already in the build as a dependency of other crates.
- Local changes: none; Course AI calls the published crate

The upstream license texts are included in:
- course-ai/src-tauri/licenses/rand/LICENSE-MIT
- course-ai/src-tauri/licenses/rand/LICENSE-APACHE
- course-ai/src-tauri/licenses/rand/COPYRIGHT

## llama.cpp (`llama-server`) b12428

- Project: llama.cpp, LLM inference in C/C++
- Source: https://github.com/ggml-org/llama.cpp (release tag b12428)
- License: MIT
- Usage: the `llama-server` sidecar shipped with the desktop app. It runs the local Qwen3-ASR speech recognition model, the local embedding model and the on-device small model for chapters, summaries and mind maps (`llm/local.rs`, `pipeline/llama_asr.rs`, `pipeline/semantic.rs`). Course AI starts it as a separate process on 127.0.0.1 and talks to its HTTP API.
- Local changes: none; the official release builds (Windows) or a build of the tagged source (macOS) are bundled unmodified

The upstream license text is included in:
- course-ai/src-tauri/licenses/llama.cpp/LICENSE

## Qwen3.5 2B / 4B (GGUF, Q4_K_M)

- Project: Qwen3.5 language models by the Qwen team, Alibaba Cloud; GGUF quantizations published by Unsloth
- Source: https://huggingface.co/Qwen/Qwen3.5-2B, https://huggingface.co/Qwen/Qwen3.5-4B; files from https://huggingface.co/unsloth/Qwen3.5-2B-GGUF and https://huggingface.co/unsloth/Qwen3.5-4B-GGUF (pinned revisions, also mirrored on ModelScope)
- License: Apache-2.0
- Usage: the optional on-device small model (`llm/local.rs`). The weights are not bundled: the user downloads one file from Settings → AI models or the first-run setup, and it is checked against a pinned SHA-256 before use.
- Local changes: none; the published files are used as downloaded

The upstream license text is included in:
- course-ai/src-tauri/licenses/qwen3.5/LICENSE

## @magpie-community/opencode-trae-auth 0.2.102

- Project: opencode-trae-auth, Trae CN / Trae Global sign-in and model requests for opencode (the Trae provider lives in `packages/trae` of the magpie-community plugins repository)
- Source: https://github.com/magpie-community/plugins (`packages/trae`)
- Package: https://www.npmjs.com/package/@magpie-community/opencode-trae-auth/v/0.2.102
- License: MIT; parts of `v5bridge.mjs` are adapted from Apache-2.0 code, and parts of `agentv3.mjs` from MIT code (see below)
- Usage: Course AI's Trae CN v5 chat channel (`src-tauri/src/llm/trae_v5.rs`): the request template (`src-tauri/src/llm/trae_v5_template.json`, copied unchanged from the package), the AES-256-GCM request sealing, the v5 request headers and body fields, the SSE event shapes, the ToolSearch → DeferExecuteTool continuation and the image upload calls
- Local changes: the protocol and its retry/continuation rules were rewritten in Rust; the prompt flattening, 180k-token budget and image placeholders follow the package's rules; the tool rule wording is kept from Trae-mouth (see below)

The upstream license texts are included in:
- course-ai/src-tauri/licenses/opencode-trae-auth/LICENSE-MIT
- course-ai/src-tauri/licenses/opencode-trae-auth/LICENSE-APACHE

Parts of the v5 channel are adapted from the following projects, as noted in the package's own THIRD_PARTY_NOTICES.md:

- [shuishuipingan/trae2api-hub](https://github.com/shuishuipingan/trae2api-hub) (`trae_agent_v3.py`) — MIT, Copyright (c) 2026 Trae2API-Hub contributors: the image upload calls (`upload_image`) and the tool label/unwrap rules
- [taylorpelisse/Trae-mouth](https://github.com/taylorpelisse/Trae-mouth) (`app/upstream/native_v5.py`) — Apache-2.0: the wording of the v5 tool rule at the end of the prompt, how a refused bare-name tool call is told apart in the history events, and the reminder sent after one

## Projects whose ideas were borrowed (no code copied)

These open-source projects shaped how some features work. Course AI took only the approach or the user-facing idea and wrote its own implementation; no source code, prompts, assets or text from them is included. They are listed for credit, not because their licenses apply. Two of them (Readest and asbplayer) are AGPL-3.0: nothing from them is in Course AI beyond the idea described here.

| Project | License | Idea taken | Where in Course AI |
| --- | --- | --- | --- |
| [video-subtitle-extractor](https://github.com/YaoFANGUK/video-subtitle-extractor) | Apache-2.0 | Find the subtitle band first, sample only that band, keep one frame per sentence by a change fingerprint, then OCR | `pipeline/hard_subtitle.rs` |
| [VideoLingo](https://github.com/Huanshere/VideoLingo) | Apache-2.0 | Translate, then check each line, then revise only the lines that fail | `pipeline/translate.rs` |
| [DeepTutor](https://github.com/HKUDS/DeepTutor) | Apache-2.0 | Long-term memory about the learner that the assistant proposes and the user confirms; exporting exam days and the review schedule as an .ics calendar | `commands/assistant_memory.rs`, `lib/studyCalendar.ts`, `commands/calendar_export.rs` |
| [OpenMAIC](https://github.com/THU-MAIC/OpenMAIC) | MIT | A short classroom discussion between a teacher and two students | `commands/board_note.rs` (`cmd_board_discussion`) |
| [open-notebook](https://github.com/lfnovo/open-notebook) | MIT | Turn study material into a two-voice podcast | `pipeline/review_podcast.rs` |
| [LightRAG](https://github.com/HKUDS/LightRAG) | MIT | Retrieve along a graph of entities and the relations between them | `pipeline/concept_graph.rs` |
| [asbplayer](https://github.com/asbplayer/asbplayer) | AGPL-3.0 | Pause at the end of every subtitle line; review cards that replay their source sentence | `lib/sentencePause.ts`, `study/SourceClip.tsx` |
| [Media Extended](https://github.com/aidenlx/media-extended) (Obsidian plugin) | see upstream | Crop a region of the frame before inserting it; templates for timestamp notes | `notes/FrameCropDialog.tsx`, `lib/stampTemplate.ts` |
| [Hypothesis client](https://github.com/hypothesis/client) | see upstream | Anchor an annotation by its quote plus the text before and after it (W3C TextQuoteSelector), with fuzzy re-anchoring | `lib/textAnchor.ts` |
| [Loro](https://github.com/loro-dev/loro) | MIT | Merge concurrent edits of one document instead of last-writer-wins | `sync/note_merge.rs` |
| [Readest](https://github.com/readest/readest) | AGPL-3.0 | Read aloud and highlight the sentence being read | `lib/readAloud.ts`, `notes/useReadAloud.ts` |
| [BiliNote](https://github.com/JefferyHcool/BiliNote) | MIT | Its issue tracker: bilingual transcript export, tolerant model addresses; the "extra requirements" box when regenerating notes; one proxy setting shared by AI requests, downloads and Bilibili | `export.rs`, `llm/openai.rs`, `llm/gemini.rs`, `llm/prompts.rs`, `workspace/RegenerateNotesDialog.tsx`, `net_proxy.rs` |
| [VideoCaptioner](https://github.com/WEIFENG2333/VideoCaptioner) | GPL-3.0 | Re-split recognized speech into lines by meaning with an LLM before correcting it (here the model only quotes where each line ends; timings come from word timestamps) | `pipeline/resegment.rs` |
| [learnharness](https://github.com/amosblomqvist/learnharness) | AGPL-3.0 | An identity check before merging concepts (merge only true synonyms, not special cases or related ideas) and keeping the merged names as aliases; marking your confidence before answering; prerequisite links between concepts, kept free of cycles | `pipeline/concepts.rs`, `commands/quiz_answers.rs`, `pipeline/concept_route.rs` |
| [LogiNote](https://github.com/GlimmerElve/LogiNote-Chinese-version-) | MIT | A right answer you guessed does not count as mastered: send it back for review; links between notes typed with `[[` and a backlinks list for each lecture and knowledge point; a quiz style that tests understanding rather than memory, each question tagged with the one kind of reasoning it asks for (compare, what if, diagnose, predict, missing evidence) | `commands/quiz_answers.rs`, `commands/note_links.rs`, `notes/noteLinkSuggestion.ts`, `llm/prompts.rs`, `pipeline/ai.rs` |
| [unyra](https://github.com/maplexrain/unyra) | MIT | An exam window: a timed paper with no feedback until you hand it in; handing in a photo of handwritten working for a vision model to grade | `commands/mock_exam.rs`, `study/MockExam.tsx`, `workspace/PhotoAnswer.tsx`, `pipeline/quiz.rs` |
| [Study-Mate](https://github.com/Miaotofu01/Study-Mate) | MIT | Lay out a learning route before teaching: an order to learn things in | `pipeline/concept_route.rs`, `knowledge/ConceptsPanel.tsx` |
| [archify](https://github.com/tt-a1i/archify) | Apache-2.0 | Have the model describe a diagram as structured data that is validated and then drawn in code, instead of asking it for raw SVG | `lib/diagram.ts`, `ui/DiagramBlock.tsx` |
| [Vditor](https://github.com/Vanessa219/vditor) | MIT | Add a space between Chinese and Latin text; turn links to outside images into images the app stores itself; a Markdown source mode next to the rich editor | `text_spacing.rs`, `notes/remoteImages.ts`, `notes/markdownSource.ts` |
| [MarkText](https://github.com/marktext/marktext) | MIT | A quick-insert menu for blocks; a find-and-replace bar; `$…$` turning into a formula as you type | `notes/slashCommands.ts`, `notes/findReplace.ts`, `notes/mathNode.ts` |
| [BiliFocus](https://www.bilibili.com/video/BV1SDCTzYEo8/) by 渚月_NagiLune (suggested in a community pull request) | Not stated | Darken white-background video frames by inverting luminance while keeping chroma. Only the idea: the CSS filter chain was derived independently, and the per-frame test for white slides is our own | `lib/videoTone.ts`, `player/useVideoTone.ts` |
| WorkBuddy credits bridge by mojuan661 (community pull request wansui976/CoursePilot#44) | Not stated | The measured WorkBuddy request shapes: login, token refresh, model list, credits and daily check-in endpoints, the headers the official client sends, and quirks such as rejecting empty message content and the 100k-token context. Only the protocol notes: the client, token handling and settings UI were written independently in Rust and React | `llm/workbuddy.rs`, `commands/workbuddy.rs`, `settings/WorkBuddyAccount.tsx` |
| [work2api](https://github.com/YuapXc/work2api) | No license stated (so nothing is copied) | Protocol notes only: WorkBuddy's paged credits query, package fields to count (cycle quota, expired packages), error codes, rate-limit headers and DeepSeek tool-call tags; Qoder's PAT→job-token exchange, COSY signing/session crypto (RSA-wrapped temporary key, AES-CBC identity, MD5 signature, custom-alphabet base64), stable device-fingerprint derivation, model-list and enveloped SSE shapes; Trae's local credential container, OAuth token exchange, model catalog and named SSE events. All code was written independently; no source code was copied | `llm/workbuddy.rs`, `llm/workbuddy/dsml.rs`, `llm/qoder.rs`, `llm/trae.rs` |
| [pydantic-ai-go](https://github.com/Kludex/pydantic-ai-go) (`ai/models/openaichatgpt`) | MIT | How an open-source app uses OpenAI's Sign in with ChatGPT: the dynamic client registration and reuse of the issued client id, the per-installation host id, the loopback callback ports, the plan scope that must come back in the token reply, single-use refresh tokens, the terminal refresh error codes, revocation through the discovery document, and the Responses request rules (always streaming, `store:false`, developer role, tools in an `additional_tools` item). Only these facts; the code was written independently in Rust | `llm/chatgpt.rs`, `commands/chatgpt.rs`, `settings/ChatGptAccount.tsx` |
| Sign in with ChatGPT notes in [relmio](https://github.com/Demonbane18/relmio), [fyai](https://github.com/pantoniou/fyai) and [nautilo](https://github.com/agentsea/nautilo) | see upstream | Facts checked against the live service: the model catalog shape (`models[].slug`, `visibility`), `response.completed` arriving with an empty `output`, usage-limit errors arriving mid-stream as `response.failed`, the plan error codes and the usage page. Only the facts; no code was copied | `llm/chatgpt.rs` |
| [vtcode](https://github.com/vinhnx/vtcode) (`vtcode-auth`) and the [OpenRouter TypeScript SDK](https://github.com/OpenRouterTeam/typescript-sdk) | MIT; Apache-2.0 | How a local app uses OpenRouter's OAuth PKCE sign-in: a `localhost` callback on any port, then exchanging the code and verifier at `/api/v1/auth/keys` for a user key, and what the 400 / 403 replies mean. Only these facts; the callback server, the secret callback path and the settings UI were written independently | `llm/openrouter.rs`, `llm/loopback.rs`, `settings/OpenRouterLogin.tsx` |
| [deepseek-harness-codearts issue #IL25VS](https://gitee.com/iJetLi/deepseek-harness-codearts/issues/IL25VS) and [magpie-community/plugins#2354](https://github.com/magpie-community/plugins/pull/2354) | Not stated (issue discussion) | One protocol fact: Trae CN now accepts only a 15-digit numeric `X-Device-Id` with a 64-hex `X-Machine-Id`; older 16-digit/32-hex shapes are rejected for chat with code 4011 while catalog and check-in still work. Only the fact; the derivation and request code are our own | `llm/trae.rs` |
