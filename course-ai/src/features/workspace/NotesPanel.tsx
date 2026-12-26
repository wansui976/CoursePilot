import { useTranslation } from "react-i18next";
import { ObsidianSyncNotice } from "./notes/ObsidianSyncNotice";
import { OnlineNotesMergeNotice } from "./notes/OnlineNotesMergeNotice";
import { useOptionalShell } from "@/app/shell";
import type { ObsidianSendResult } from "@/lib/ipc/obsidian";
import { taskMeta } from "@/lib/backgroundTasks";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { type Editor, EditorContent, type JSONContent, useEditor } from "@tiptap/react";
import { type ExportItem } from "./ExportMenu";
import {
  ArchiveRestore,
  FileCode2,
  FileText,
  Lightbulb,
  Loader2,
  NotebookPen,
  PencilLine,
  Search,
  Square,
  Volume2,
  X,
} from "lucide-react";
import { NodeSelection } from "@tiptap/pm/state";
import { PencilMargin } from "./notes/PencilMargin";
import { NoteTabs } from "./notes/NoteTabs";
import { isMobile } from "@/lib/mobileFiles";
import type { NoteAnnotation } from "@/lib/ipc/media";
import { Button } from "@/ui/button";
import { TextSkeleton } from "@/ui/skeleton";
import { ErrorNote } from "@/ui/ErrorNote";
import { LoadFailed } from "@/ui/LoadFailed";
import { useNoteCapture } from "@/stores/noteCapture";
import { keyLabel, useShortcuts } from "@/stores/shortcuts";
import { usePlayer } from "@/stores/player";
import { PanelActions, inlineActionButtonClass } from "./PanelActions";
import { NoteHistoryDialog } from "./notes/NoteHistoryDialog";
import { noteContentToDoc } from "./notes/noteVersionContent";
import { saveShareCard, shareCardHeader, useShareCardLabels } from "./useShareCard";
import { renderNotesCard } from "@/lib/shareCard/render";
import { exportNotesDocx } from "./exportNotesDocx";
import { ipc } from "@/lib/ipc";
import { useObsidianAccess } from "@/lib/useObsidian";
import { markdownToTiptap } from "@/lib/markdownToTiptap";
import { countWords, readingMinutes } from "@/lib/wordCount";
import { NOTE_TEMPLATES, templateMarkdown, type NoteTemplate } from "@/lib/noteTemplates";
import { tiptapToMarkdown } from "@/lib/tiptapToMarkdown";
import { readVideoResumeState, writeVideoResumeState } from "@/lib/resumeState";
import { useKeyboardInset } from "@/lib/useKeyboardInset";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { RegenerateNotesDialog } from "./RegenerateNotesDialog";
import { rememberNoteInstruction } from "./regenerateNotesInstructions";
import { installTimestampClick } from "./notes/timestampNode";
import { useReadAloud } from "./notes/useReadAloud";
import { speechLang, useVoices } from "@/lib/speech";
import { notesExtensions } from "./notes/extensions";
import { NoteLinkSuggestion, noteLinkCandidates, type NoteLinkItem } from "./notes/noteLinkSuggestion";
import { SuggestionPicker } from "./notes/SuggestionPicker";
import { useSuggestionMenu } from "./notes/useSuggestionMenu";
import { SLASH_KEYWORDS, SlashCommands, slashMatches, type SlashCommand } from "./notes/slashCommands";
import { MathEditor, type MathDraft } from "./notes/MathEditor";
import { SlashIcon } from "./notes/SlashIcon";
import { FindReplace } from "./notes/findReplace";
import { FindBar } from "./notes/FindBar";
import { SourceModeShortcut, docToSource, sourceToDoc } from "./notes/markdownSource";
import { MarkdownSourceView } from "./notes/MarkdownSourceView";
import { LectureBacklinks } from "./notes/NoteBacklinks";
import {
  captureFrameBlocks,
  captureFrameImage,
  frameBlocks,
  imageBlocks,
  imageFilesFromTransfer,
  insertBlocks,
  storeNoteImage,
  type StoredImage,
} from "./notes/insertImages";
import { ImageTooLargeError, ImageUnreadableError } from "./notes/prepareImage";
import { looksLikeMarkdown, markdownPasteContent } from "./notes/pasteMarkdown";
import { LOCALIZE_IMAGES_META, RemoteImages } from "./notes/remoteImages";
import { loadDocument } from "./notes/loadDocument";
import { insertNoteStamp } from "./notes/insertNoteStamp";
import { FrameCropDialog } from "./notes/FrameCropDialog";
import { stampContext } from "./notes/stampContext";
import { cropImage, type CropRect } from "@/lib/cropImage";
import { useIsOnlineLecture } from "@/lib/onlineLecture";
import { renderStampTemplate } from "@/lib/stampTemplate";
import { displayTitle } from "@/lib/videoTitle";
import { useNoteTemplates } from "@/stores/noteTemplates";
import { NotesToolbar } from "./notes/NotesToolbar";
import { TimestampToggle } from "./TimestampToggle";
import { useTimestampPrefs } from "@/stores/timestampPrefs";
import { loadHandFont, useNotePaper } from "@/stores/notePaper";
import {
  notesCoordinator,
  type NotesSaveStatus,
} from "@/lib/notesCoordinator";

/**
 * 保存状态旁边的字数（悬停看大约几分钟读完）。自己订阅编辑器的 update、停笔一会儿再数，
 * 不让整个笔记面板跟着每个按键重渲染。
 */
function NoteWordCount({ editor }: { editor: Editor | null }) {
  const { t } = useTranslation();
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!editor) return;
    let timer = 0;
    const recount = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!editor.isDestroyed) setCount(countWords(editor.state?.doc.textContent ?? ""));
      }, 300);
    };
    recount();
    editor.on?.("update", recount);
    return () => {
      window.clearTimeout(timer);
      editor.off?.("update", recount);
    };
  }, [editor]);
  if (count === 0) return null;
  return (
    <span
      className="ca-notes-wordcount flex-none text-xs tabular-nums text-[var(--text-faint)]"
      title={t("notes.readingTime", { count: readingMinutes(count) })}
    >
      {t("notes.wordCount", { count, formatted: count.toLocaleString() })}
    </span>
  );
}

const SAVE_STATUS_I18N: Record<NotesSaveStatus, string> = {
  unsaved: "notes.unsaved",
  saving: "notes.saving",
  saved: "notes.saved",
  error: "notes.error",
};
/** 一次改动后正文只剩不到这个比例、且原先至少这么长，就提示「笔记一下子少了一大半」。 */
const DROP_RATIO = 0.2;
const DROP_MIN_LENGTH = 200;

function docTextLength(editor: { state?: { doc: { textContent: string } } }): number {
  return editor.state?.doc.textContent.length ?? 0;
}

/** 恢复笔记滚动位置后钉住多久（毫秒）：盖住编辑器排版、图片加载撑高正文的那段时间。 */
const RESTORE_PIN_MS = 2500;

export function NotesPanel({ videoId }: { videoId: string }) {
  const shell = useOptionalShell();
  const selectedVideo = shell?.selectedVideo;
  const { t } = useTranslation();
  // 笔记互链（[[ ]]）的候选：这门课的各讲和知识点。
  const linkVideos = shell?.courseVideos ?? [];
  const courseId =
    linkVideos.find((video) => video.id === videoId)?.course_id ??
    (selectedVideo?.id === videoId ? selectedVideo.course_id : null);
  const conceptsQuery = useQuery({
    ...queries.courseConcepts(courseId),
    staleTime: 60_000,
  });
  const linkTargetsRef = useRef({ videos: linkVideos, concepts: conceptsQuery.data ?? [] });
  linkTargetsRef.current = { videos: linkVideos, concepts: conceptsQuery.data ?? [] };
  const [missingLink, setMissingLink] = useState<string | null>(null);
  const linkMenu = useSuggestionMenu<NoteLinkItem>((query) =>
    noteLinkCandidates(
      query,
      linkTargetsRef.current.videos,
      linkTargetsRef.current.concepts,
      activeVideoIdRef.current,
      (index) => t("notes.links.lecture", { index }),
      t("notes.links.concept"),
      t("common.listSep"),
    ),
  );
  // `/` 命令菜单：截图、时间戳要用到下面定义的函数，到打字时才建（那时都已就绪）。
  const slashMenu = useSuggestionMenu<SlashCommand>((query) => slashMatches(query, slashCommands()));
  const [mathDraft, setMathDraft] = useState<MathDraft | null>(null);
  // 查找 / 替换栏：Ctrl/⌘+F（替换 Ctrl+H、⌘⌥F）或格式条「更多」打开；再按一次换成选中的字。
  const [findOpen, setFindOpen] = useState<{ query: string; replace: boolean; nonce: number } | null>(null);
  // Markdown 源码模式：源码框里改的字停一会儿再转回编辑器（编辑器藏着不卸载），照常自动保存。
  const [source, setSource] = useState<string | null>(null);
  const sourceRef = useRef<{ text: string; base: JSONContent; target: string; dirty: boolean; timer: number | null }>({
    text: "",
    base: { type: "doc" },
    target: videoId,
    dirty: false,
    timer: null,
  });
  // 换了一讲：查找栏、源码模式都收起（源码里没转回去的字在下面的 layout effect 里先存给原来那讲）。
  const [modeFor, setModeFor] = useState(videoId);
  if (modeFor !== videoId) {
    setModeFor(videoId);
    setFindOpen(null);
    setSource(null);
  }
  const openFindRef = useRef<(replace: boolean) => void>(() => {});
  openFindRef.current = (replace) => {
    const current = editorRef.current;
    const { from, to } = current?.state.selection ?? { from: 0, to: 0 };
    const selected = current && to > from ? current.state.doc.textBetween(from, to, " ") : "";
    setFindOpen((open) => ({
      query: selected && !selected.includes("\n") && selected.length <= 100 ? selected : (open?.query ?? ""),
      replace: replace || Boolean(open?.replace),
      nonce: (open?.nonce ?? 0) + 1,
    }));
  };
  const notePaper = useNotePaper((state) => state.paper);
  const noteFont = useNotePaper((state) => state.font);
  useEffect(() => {
    if (noteFont === "hand") void loadHandFont();
  }, [noteFont]);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const showTimestamps = useTimestampPrefs((s) => s.showTimestamps);
  const qc = useQueryClient();
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  // 是否已经真正按历史位置恢复过（而不是只在骨架上试了一下）。
  // StrictMode（dev）挂载后会立刻跑一次 cleanup，那时还没恢复，不能把 0 写回本地。
  const restoreReadyRef = useRef<string | null>(null);
  // 这篇笔记最后停在哪（像素）：滚动时更新，卸载时照它写回，不在卸载时现读 DOM。
  const lastScrollTopRef = useRef(0);
  const pinUntilRef = useRef(0);
  // 用户在哪篇笔记里放过光标（点进正文、打过字）。「记一笔」据此决定插在光标处还是接在末尾：
  // 刚打开时 ProseMirror 的选区默认停在文档开头，那不是用户选的位置。按视频 id 记，换视频即失效。
  const cursorPlacedRef = useRef<string | null>(null);
  const [writeState, setWriteState] = useState(() =>
    notesCoordinator.getState(videoId),
  );
  const [hasLocalEdits, setHasLocalEdits] = useState(false);
  const activeVideoIdRef = useRef(videoId);
  activeVideoIdRef.current = videoId;

  useEffect(() => {
    setWriteState(notesCoordinator.getState(videoId));
    return notesCoordinator.subscribe(videoId, setWriteState);
  }, [videoId]);

  const notesQuery = useQuery(queries.notes(videoId));
  const notesContent = notesQuery.data;
  const localDraft = notesCoordinator.getDraft(videoId);

  const [historyOpen, setHistoryOpen] = useState(false);
  const takeNoteKey = useShortcuts((s) => s.bindings.takeNote);
  const [dropAlert, setDropAlert] = useState(false);
  // 上一次的正文长度：装载时重置，每次编辑后更新，用来发现「一下子少了一大半」。
  const lastTextLengthRef = useRef(0);

  // 软键盘弹出时把格式条贴到键盘上沿（iOS 的 WKWebView 里 bottom: 0 在键盘后面）。
  // 量下笔记面板的位置和格式条高度：格式条变成 position: fixed 后要按面板宽度落位，
  // 再用一个等高的占位块顶住正文，免得它离开文档流时内容整体上跳。
  const keyboard = useKeyboardInset();
  const docked = keyboard > 0;
  const barRef = useRef<HTMLDivElement>(null);
  const [dock, setDock] = useState<{ left: number; width: number; height: number } | null>(null);
  const measureDock = useCallback(() => {
    const root = rootRef.current;
    const bar = barRef.current;
    if (!root || !bar) return;
    const rect = root.getBoundingClientRect();
    const left = Math.round(rect.left);
    const width = Math.round(rect.width);
    const height = bar.offsetHeight;
    // 值没变就返回原对象：这个 effect 每次渲染后都跑，不能自己把自己再触发一遍。
    setDock((prev) =>
      prev && prev.left === left && prev.width === width && prev.height === height
        ? prev
        : { left, width, height },
    );
  }, []);
  // 每次渲染后都重量一次（只在键盘弹着时）。格式条要等笔记装载完才出现，
  // 只在 docked 变化时量会漏掉「先弹键盘、后出格式条」这一步，之后就再也量不到。
  useLayoutEffect(() => {
    if (docked) measureDock();
  });
  // 旋转、分栏宽度变化不会触发重渲染，另开监听主动重量。
  useEffect(() => {
    if (!docked) {
      setDock(null);
      return;
    }
    const viewport = window.visualViewport;
    window.addEventListener("resize", measureDock);
    viewport?.addEventListener("resize", measureDock);
    return () => {
      window.removeEventListener("resize", measureDock);
      viewport?.removeEventListener("resize", measureDock);
    };
  }, [docked, measureDock]);
  const dockStyle: CSSProperties | undefined =
    docked && dock
      ? {
          position: "fixed",
          left: dock.left,
          width: dock.width,
          bottom: keyboard,
          zIndex: 20,
        }
      : undefined;

  // 图片：压缩、存库是异步的，期间按钮置灰；失败提示几秒后自己消失。
  const [imageBusy, setImageBusy] = useState(false);
  const [imageError, setImageError] = useState<unknown>(null);
  const editorRef = useRef<Editor | null>(null);
  const insertImagesRef = useRef<(files: File[], at?: number) => void>(() => {});

  useEffect(() => {
    if (imageError == null) return;
    const timer = window.setTimeout(() => setImageError(null), 8000);
    return () => window.clearTimeout(timer);
  }, [imageError]);

  async function withImageWork(work: (target: string) => Promise<void>) {
    const target = videoId;
    setImageBusy(true);
    setImageError(null);
    try {
      await work(target);
    } catch (error) {
      setImageError(
        error instanceof ImageTooLargeError
          ? new Error(t("notes.imageTooLarge"))
          : error instanceof ImageUnreadableError
            ? new Error(t("notes.imageUnreadable"))
            : error,
      );
    } finally {
      setImageBusy(false);
    }
  }

  /** 存好之后再插：面板在视频之间保活，存图期间切了视频就不插，免得进了别的视频的笔记。 */
  function insertWhenStillHere(target: string, run: (editor: Editor) => void) {
    const current = editorRef.current;
    if (!current || current.isDestroyed || activeVideoIdRef.current !== target) return;
    run(current);
  }

  function insertImages(files: File[], at?: number) {
    void withImageWork(async (target) => {
      const stored: StoredImage[] = [];
      for (const file of files) stored.push(await storeNoteImage(target, file));
      insertWhenStillHere(target, (editor) => insertBlocks(editor, imageBlocks(stored), at));
    });
  }
  insertImagesRef.current = insertImages;

  /** 「记一笔」/ 截图说明按设置里的模板写（默认只有时间戳）。 */
  function templateContent(kind: "stamp" | "frame", target: string, ms: number): JSONContent[] {
    return renderStampTemplate(useNoteTemplates.getState()[kind], stampContext(qc, target, ms));
  }

  // 在线看的讲次没有视频文件，截不了图：截图和框选截图不摆出来。
  const online = useIsOnlineLecture();
  function captureFrame() {
    const ms = usePlayer.getState().currentMs;
    void withImageWork(async (target) => {
      const blocks = await captureFrameBlocks(target, ms, templateContent("frame", target, ms));
      insertWhenStillHere(target, (editor) => insertBlocks(editor, blocks));
    });
  }

  // 框选截图：先截下这一刻，摆进对话框拖出要的那一块，再存、再插。
  const [cropDraft, setCropDraft] = useState<{ target: string; ms: number; image: Blob } | null>(null);
  function captureRegion() {
    const ms = usePlayer.getState().currentMs;
    void withImageWork(async (target) => {
      const image = await captureFrameImage(target, ms);
      setCropDraft({ target, ms, image });
    });
  }
  function insertCrop(rect: CropRect | null) {
    const draft = cropDraft;
    if (!draft) return;
    void withImageWork(async (target) => {
      // 截图后切了视频：这张图属于原来那个视频，不插进现在这篇。
      if (target !== draft.target) return;
      const blob = rect ? await cropImage(draft.image, rect) : draft.image;
      const image = await storeNoteImage(target, blob);
      insertWhenStillHere(target, (editor) =>
        insertBlocks(editor, frameBlocks(image, draft.ms, templateContent("frame", target, draft.ms))),
      );
    }).finally(() => setCropDraft(null));
  }

  /** 在光标处写一笔时间戳（按「记一笔」模板）。 */
  function insertStampHere(editor: Editor) {
    const target = activeVideoIdRef.current;
    const ms = usePlayer.getState().currentMs;
    editor.chain().focus().insertContent(templateContent("stamp", target, ms)).run();
  }

  /** 打开公式编辑：新插（光标处）或改选中的 / 双击的那个公式。 */
  function openMathEditor(editor: Editor, existing?: { pos: number; latex: string; display: boolean }) {
    const at = existing?.pos ?? editor.state.selection.from;
    let rect: DOMRect | null = null;
    try {
      const coords = editor.view.coordsAtPos(at);
      rect = new DOMRect(coords.left, coords.top, 0, coords.bottom - coords.top);
    } catch {
      rect = null;
    }
    setMathDraft({
      latex: existing?.latex ?? "",
      display: existing?.display ?? false,
      pos: existing?.pos ?? null,
      rect,
    });
  }

  function applyMath(latex: string, display: boolean) {
    const draft = mathDraft;
    const current = editorRef.current;
    setMathDraft(null);
    if (!draft || !current || current.isDestroyed) return;
    if (draft.pos != null) {
      const node = current.state.doc.nodeAt(draft.pos);
      if (node?.type.name === "math") {
        current
          .chain()
          .focus()
          .command(({ tr }) => {
            tr.setNodeMarkup(draft.pos!, undefined, { ...node.attrs, latex, display });
            return true;
          })
          .run();
        return;
      }
    }
    current.chain().focus().insertContent({ type: "math", attrs: { latex, display } }).run();
  }

  /** `/` 菜单里的命令。名字和格式条用同一套说法。 */
  function slashCommands(): SlashCommand[] {
    const command = (
      id: SlashCommand["id"],
      label: string,
      run: SlashCommand["run"],
      shortcut?: string,
    ): SlashCommand => ({ id, label, keywords: SLASH_KEYWORDS[id], shortcut, run });
    const chain = (editor: Editor) => editor.chain().focus();
    return [
      command("h1", t("notesToolbar.heading1"), (e) => chain(e).setHeading({ level: 1 }).run(), "#"),
      command("h2", t("notesToolbar.heading2"), (e) => chain(e).setHeading({ level: 2 }).run(), "##"),
      command("h3", t("notesToolbar.heading3"), (e) => chain(e).setHeading({ level: 3 }).run(), "###"),
      command("bullet", t("notesToolbar.bulletList"), (e) => chain(e).toggleBulletList().run(), "-"),
      command("ordered", t("notesToolbar.orderedList"), (e) => chain(e).toggleOrderedList().run(), "1."),
      command("task", t("notesToolbar.taskList"), (e) => chain(e).toggleTaskList().run(), "[ ]"),
      command("quote", t("notesToolbar.blockquote"), (e) => chain(e).toggleBlockquote().run(), ">"),
      command("code", t("notesToolbar.codeBlock"), (e) => chain(e).toggleCodeBlock().run(), "```"),
      command("math", t("notes.slash.math"), (e) => openMathEditor(e), "$…$"),
      command(
        "table",
        t("notesToolbar.tableInsert"),
        (e) => chain(e).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
      ),
      command("divider", t("notesToolbar.divider"), (e) => chain(e).setHorizontalRule().run(), "---"),
      command("stamp", t("notes.slash.stamp"), (e) => insertStampHere(e)),
      ...(online
        ? []
        : [
            command("frame", t("notes.slash.frame"), () => captureFrame()),
            command("region", t("notes.slash.region"), () => captureRegion()),
          ]),
      command("link", t("notes.slash.link"), (e) => chain(e).insertContent("[[").run(), "[["),
    ];
  }

  function enterSource() {
    const current = editorRef.current;
    if (!current || current.isDestroyed) return;
    const base = current.getJSON();
    const text = docToSource(base);
    sourceRef.current = { text, base, target: activeVideoIdRef.current, dirty: false, timer: null };
    // 朗读念的是排版里的句子，切到源码就停。
    if (reading.speaking) reading.stop();
    setFindOpen(null);
    setSource(text);
  }

  /** 把源码框里的字转回编辑器（只在真改过、而且还是同一讲时）。 */
  function applySource() {
    const pending = sourceRef.current;
    if (pending.timer != null) window.clearTimeout(pending.timer);
    pending.timer = null;
    const current = editorRef.current;
    if (!pending.dirty || !current || current.isDestroyed || activeVideoIdRef.current !== pending.target) return;
    pending.dirty = false;
    current.commands.setContent(sourceToDoc(pending.text, pending.base));
  }

  function changeSource(text: string) {
    const pending = sourceRef.current;
    pending.text = text;
    pending.dirty = true;
    if (pending.timer != null) window.clearTimeout(pending.timer);
    pending.timer = window.setTimeout(applySource, 500);
    setSource(text);
  }

  function exitSource() {
    applySource();
    setSource(null);
    window.requestAnimationFrame(() => editorRef.current?.commands.focus());
  }

  const toggleSourceRef = useRef<() => void>(() => {});
  toggleSourceRef.current = () => (source === null ? enterSource() : exitSource());

  function debounceSave(json: string) {
    const targetVideoId = activeVideoIdRef.current;
    notesCoordinator.scheduleSave(targetVideoId, json);
  }

  const editor = useEditor({
    extensions: [
      ...notesExtensions(() => activeVideoIdRef.current),
      NoteLinkSuggestion.configure({ handlers: linkMenu.handlersRef }),
      SlashCommands.configure({ handlers: slashMenu.handlersRef }),
      FindReplace.configure({ onOpen: (replace) => openFindRef.current(replace) }),
      SourceModeShortcut.configure({ onToggle: () => toggleSourceRef.current() }),
      RemoteImages.configure({
        getVideoId: () => activeVideoIdRef.current,
        onResult: ({ failed }) => {
          if (failed) setImageError(new Error(t("notes.remoteImagesFailed", { count: failed })));
        },
      }),
    ],
    content: { type: "doc", content: [{ type: "paragraph" }] },
    editorProps: {
      attributes: {
        class: "tiptap-notes ca-reading ca-reading-measure px-5 py-4 focus:outline-none",
      },
      handlePaste: (_view, event) => {
        const data = event.clipboardData;
        if (!data) return false;
        const text = data.getData("text/plain");
        // 截图、从网页「拷贝图像」：剪贴板里只有图片，没有文字。
        // files 与 items 都看：WKWebView 里图常常只进 items（见 imageFilesFromTransfer）。
        const files = imageFilesFromTransfer(data);
        if (files.length && !text.trim()) {
          insertImagesRef.current(files);
          return true;
        }
        // 纯文本的 Markdown（.md 文件、代码编辑器、AI 对话里复制来的）转成格式；
        // 带 HTML 的（网页、文档）交给编辑器默认处理。
        if (!data.getData("text/html") && looksLikeMarkdown(text)) {
          editorRef.current
            ?.chain()
            .focus()
            .setMeta(LOCALIZE_IMAGES_META, true)
            .insertContent(markdownPasteContent(text))
            .run();
          return true;
        }
        return false;
      },
      // 双击公式、或选中公式后回车：打开公式编辑改它。
      handleDoubleClickOn: (_view, _pos, node, nodePos) => {
        if (node.type.name !== "math" || !editorRef.current) return false;
        openMathEditor(editorRef.current, {
          pos: nodePos,
          latex: String(node.attrs.latex ?? ""),
          display: Boolean(node.attrs.display),
        });
        return true;
      },
      handleKeyDown: (view, event) => {
        if (event.key !== "Enter" || !editorRef.current) return false;
        const selection = view.state.selection;
        if (!(selection instanceof NodeSelection) || selection.node.type.name !== "math") return false;
        openMathEditor(editorRef.current, {
          pos: selection.from,
          latex: String(selection.node.attrs.latex ?? ""),
          display: Boolean(selection.node.attrs.display),
        });
        return true;
      },
      handleDrop: (view, event, _slice, moved) => {
        if (moved) return false;
        const files = imageFilesFromTransfer(event.dataTransfer);
        if (!files.length) return false;
        event.preventDefault();
        const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
        insertImagesRef.current(files, at);
        return true;
      },
    },
    onFocus: () => {
      cursorPlacedRef.current = activeVideoIdRef.current;
    },
    onUpdate: ({ editor }) => {
      setHasLocalEdits(true);
      const length = docTextLength(editor);
      const previous = lastTextLengthRef.current;
      if (previous >= DROP_MIN_LENGTH && length < previous * DROP_RATIO) setDropAlert(true);
      else if (length >= previous * DROP_RATIO) setDropAlert(false);
      lastTextLengthRef.current = length;
      debounceSave(JSON.stringify(editor.getJSON()));
    },
  });

  editorRef.current = editor;
  /** 哪一讲的笔记已经装进编辑器（和 Obsidian 比对要等装好，否则拿到的是空文档）。 */
  const [loadedFor, setLoadedFor] = useState<string | null>(null);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    return notesCoordinator.registerEditor(videoId, {
      getDocument: () => editor.getJSON(),
      replaceDocument: (document) => {
        editor.commands.setContent(document, { emitUpdate: false });
        setHasLocalEdits(true);
      },
    });
  }, [editor, videoId]);

  // 加载已有笔记：content_json（"{...}"）或 content_md（markdown）
  //
  // 装载（loadDocument）里的 setContent 必须显式 emitUpdate:false。**装载不是编辑**，而 tiptap 3 的
  // setContent 默认会发 update 事件（2.x 默认不发，升级时这个默认值反过来了）。
  // 不关掉的话，光是打开笔记标签就会走一遍去抖自动保存：把刚读出来的内容原样写回、
  // 盖上「用户编辑于此刻」的戳、再推一条云同步——内容一个字都没变。
  // 更糟的是下面那条清空分支：查询失败时 notesContent 是 undefined，编辑器被清空、
  // 顺手把一份空文档存回库里，用户的笔记就没了。
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const loadInto = (content: Parameters<typeof loadDocument>[1]) => {
      loadDocument(editor, content);
      lastTextLengthRef.current = docTextLength(editor);
      setDropAlert(false);
      setLoadedFor(videoId);
    };
    // 卸载刷盘失败或助手追加失败时，协调器里的草稿比数据库查询更新，必须优先恢复。
    const recoverableDraft = notesCoordinator.getDraft(videoId);
    if (recoverableDraft) {
      try {
        const parsed = JSON.parse(recoverableDraft);
        if (parsed?.type === "doc") {
          loadInto(parsed);
        }
      } catch {
        // 协调器只接收 Tiptap JSON；损坏草稿保留错误状态，不拿空文档覆盖它。
      }
      return;
    }
    // 还在查库时什么都不动，免得先闪一下空编辑器。
    if (notesQuery.isPending) return;
    // 查询失败时 data 是 undefined，和「这个视频没有笔记」长得一模一样。此时绝不能
    // 按空笔记处理：编辑器一清空就会被当成用户把笔记删了。
    if (notesQuery.isError) return;
    if (notesContent == null || notesContent.trim() === "") {
      // 这个视频还没有笔记 —— 必须把编辑器清空。面板在标签之间是保活的（不重建），
      // 早退就会继续显示上一个视频的笔记；用户一旦在上面接着打字，那份内容会被
      // 存到**新视频**名下，等于把别人的笔记搬了家。
      loadInto({ type: "doc", content: [{ type: "paragraph" }] });
      return;
    }
    try {
      const parsed = JSON.parse(notesContent);
      if (parsed && parsed.type === "doc") {
        loadInto(parsed);
        return;
      }
    } catch {
      // 非 JSON → 当作 markdown
    }
    loadInto(markdownToTiptap(notesContent));
  }, [editor, videoId, notesContent, notesQuery.isError, notesQuery.isPending]);

  useEffect(() => {
    setHasLocalEdits(false);
  }, [videoId]);

  // 源码模式里还没转回编辑器的字：切视频 / 卸载前直接交给协调器存给原来那讲
  // （layout 的清理先于下面那个刷盘的清理跑，编辑器这时也还没换成下一讲）。
  useLayoutEffect(() => {
    return () => {
      const pending = sourceRef.current;
      if (pending.timer != null) window.clearTimeout(pending.timer);
      pending.timer = null;
      if (!pending.dirty || pending.target !== videoId) return;
      pending.dirty = false;
      notesCoordinator.scheduleSave(videoId, JSON.stringify(sourceToDoc(pending.text, pending.base)));
    };
  }, [videoId]);

  // 每次 onUpdate 都已经同步进入协调器草稿；切视频/卸载只需取消去抖并立刻刷盘。
  useEffect(() => {
    return () => {
      void notesCoordinator.flush(videoId).catch((error) => {
        console.error(`Failed to flush notes for video ${videoId}`, error);
      });
    };
  }, [videoId]);

  useEffect(() => {
    if (rootRef.current) return installTimestampClick(rootRef.current);
  }, []);

  // 点笔记里的 [[链接]]：打开那一讲，或在知识点页上打开那个知识点。从 Markdown 转来的没有 id，按名字找。
  const openNoteLinkRef = useRef<(kind: string, id: string, label: string) => void>(() => {});
  openNoteLinkRef.current = (kind, id, label) => {
    const name = label.trim().toLowerCase();
    const lecture = displayTitle(label.trim()).toLowerCase();
    const { videos, concepts } = linkTargetsRef.current;
    const video =
      kind !== "concept"
        ? videos.find((one) => (id ? one.id === id : displayTitle(one.title.trim()).toLowerCase() === lecture))
        : undefined;
    if (video) {
      if (video.id !== videoId) shell?.openVideo(video.id);
      return;
    }
    const concept =
      kind !== "video"
        ? concepts.find((one) =>
            id
              ? one.id === id
              : [one.name, ...(one.aliases ?? [])].some((alias) => alias.trim().toLowerCase() === name),
          )
        : undefined;
    if (concept && courseId) {
      shell?.openConcept(courseId, concept.id, concept.name);
      return;
    }
    setMissingLink(label);
  };
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const handler = (event: MouseEvent) => {
      const target = (event.target as HTMLElement).closest<HTMLElement>("[data-note-link]");
      if (!target) return;
      event.preventDefault();
      openNoteLinkRef.current(target.dataset.noteLink ?? "", target.dataset.id ?? "", target.textContent ?? "");
    };
    root.addEventListener("click", handler);
    return () => root.removeEventListener("click", handler);
  }, []);
  useEffect(() => {
    if (!missingLink) return;
    const timer = window.setTimeout(() => setMissingLink(null), 4000);
    return () => window.clearTimeout(timer);
  }, [missingLink]);

  // 「记一笔」：笔记装载完成后插入当前时间戳。用户在这篇笔记里放过光标就插在光标处，
  // 否则接在末尾（见 insertNoteStamp）；插完把落点滚进视野——以前固定滚到底，
  // 改成插在光标处后，光标在中间时反而把刚插的时间戳滚出了屏幕。
  const captureRequest = useNoteCapture((s) => s.request);
  useEffect(() => {
    if (!captureRequest || captureRequest.videoId !== videoId) return;
    if (!editor || editor.isDestroyed || notesQuery.isPending) return;
    // 刚恢复完滚动位置的钉住期里也要让插入点滚进视野，不能被拉回去。
    pinUntilRef.current = 0;
    insertNoteStamp(
      editor,
      captureRequest.ms,
      cursorPlacedRef.current === videoId,
      renderStampTemplate(useNoteTemplates.getState().stamp, stampContext(qc, videoId, captureRequest.ms)),
    );
    cursorPlacedRef.current = videoId;
    useNoteCapture.getState().done(captureRequest.nonce);
  }, [captureRequest, editor, notesQuery.isPending, videoId, qc]);

  // 卸载时补写最后一次滚动位置。写的是 onScroll 记下的值，不能在 cleanup 里现读容器：
  // 离开工作台（进设置、回收站……）时视图已经整块卸掉，那时读到的 scrollTop 永远是 0，
  // 刚存好的位置就被 0 覆盖——回来笔记总在开头。
  useEffect(() => {
    return () => {
      // StrictMode（dev）会在首次挂载后立刻跑一次 cleanup：那时还没恢复过，不能写。
      if (restoreReadyRef.current === videoId) {
        writeVideoResumeState(videoId, { notesScrollTop: lastScrollTopRef.current });
      }
    };
  }, [videoId]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    // 正文还没落定先不动：在骨架上恢复会被浏览器夹回 0。等真正的正文（或本地草稿）渲染出来再恢复。
    if (notesQuery.isPending) return;
    if (restoreReadyRef.current !== videoId) {
      lastScrollTopRef.current = readVideoResumeState(videoId).notesScrollTop;
      restoreReadyRef.current = videoId;
      // 恢复后的一小段时间里钉住这个位置：编辑器排版、图片撑开会让上方内容变高，浏览器的
      // 滚动锚定随之把视区往下挪（实测 400 → 624），那不是用户滚的，不能当新位置存下。
      pinUntilRef.current = performance.now() + RESTORE_PIN_MS;
    }
    pinRestoredScroll();
    const content = scroller.firstElementChild;
    if (!content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => pinRestoredScroll());
    observer.observe(content);
    const stop = window.setTimeout(() => observer.disconnect(), RESTORE_PIN_MS);
    return () => {
      observer.disconnect();
      window.clearTimeout(stop);
    };
  }, [notesContent, videoId, notesQuery.isPending]);

  /** 还在钉住期内（用户没动手）就把视区拉回恢复的位置。返回是否还在钉住期。 */
  function pinRestoredScroll() {
    const scroller = scrollerRef.current;
    if (!scroller || performance.now() > pinUntilRef.current) return false;
    const target = lastScrollTopRef.current;
    if (Math.abs(scroller.scrollTop - target) > 1) scroller.scrollTop = target;
    return true;
  }

  // 用户在笔记里动了手（滚轮、触摸、按键、按住滚动条），位置就交给他。
  function releaseRestorePin() {
    pinUntilRef.current = 0;
  }

  function rememberNotesScroll() {
    const scroller = scrollerRef.current;
    // 还没恢复完不算数；钉住期内的滚动是排版造成的，拉回去。
    if (!scroller || restoreReadyRef.current !== videoId) return;
    if (pinRestoredScroll()) return;
    lastScrollTopRef.current = scroller.scrollTop;
    writeVideoResumeState(videoId, { notesScrollTop: scroller.scrollTop });
  }

  // 铅笔批注：AI 读一遍编辑器里的当前内容，在页边写几句。
  const annotationsQuery = useQuery({
    queryKey: qk.noteAnnotations(videoId),
    queryFn: () => ipc.ai.noteAnnotations(videoId),
  });
  const annotationCount = annotationsQuery.data?.length ?? 0;
  // 朗读：按笔记的语言找系统声音，没有就不放这个按钮。
  const readVoices = useVoices(speechLang((localDraft ?? notesContent ?? "").slice(0, 4000)));
  const reading = useReadAloud(editor);
  // 批注、生成笔记都要等模型好一会儿，期间可以切去别的讲；面板不重挂。mutationKey 带上视频，
  // 切走以后这次请求的回调（写批注缓存、生成中的提示、后台任务列表）还按原来那一讲走，
  // 不会把上一讲的批注写到这一讲的页边。「进行中」从 mutation 缓存里按视频查。
  const annotateKey = ["notes", "annotate", videoId] as const;
  const annotate = useMutation({
    mutationKey: annotateKey,
    mutationFn: () => {
      if (!editor || editor.isDestroyed) return Promise.reject(new Error(t("notes.editorUnavailable")));
      return ipc.ai.annotateNotes(videoId, tiptapToMarkdown(editor.getJSON()));
    },
    onSuccess: (list: NoteAnnotation[]) => qc.setQueryData(qk.noteAnnotations(videoId), list),
  });

  const annotating =
    useMutationState({ filters: { mutationKey: annotateKey, exact: true, status: "pending" } })
      .length > 0;

  const generateKey = ["notes", "generate", videoId] as const;
  const generate = useMutation({
    mutationKey: generateKey,
    meta: taskMeta("notes", { videoId }),
    mutationFn: async (instruction: string) => {
      // 生成前先把协调器中的实时草稿刷盘；后端还会用内容快照 CAS 防止请求期间的新编辑。
      await notesCoordinator.flush(videoId);
      return instruction
        ? ipc.ai.generate(videoId, "notes", { instruction })
        : ipc.ai.generate(videoId, "notes");
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: qk.artifact("notes", videoId) });
    },
  });
  const generating =
    useMutationState({ filters: { mutationKey: generateKey, exact: true, status: "pending" } })
      .length > 0;

  // 空笔记里铺一份模板骨架：一次普通编辑（能 ⌘Z 撤回、照常自动保存），光标落在第一条。
  function applyTemplate(template: NoteTemplate) {
    const current = editorRef.current;
    if (!current || current.isDestroyed) return;
    const headings = t(`notes.templates.${template}.body`).split("|");
    current.chain().focus().setContent(markdownToTiptap(templateMarkdown(headings))).run();
    // 光标放到第一个小节的空条目里，直接开写。
    let target: number | null = null;
    current.state?.doc.descendants((node, pos) => {
      if (target != null) return false;
      if (node.type.name === "paragraph" && node.content.size === 0) target = pos + 1;
      return true;
    });
    if (target != null) current.commands.setTextSelection(target);
  }

  // 重新生成先弹一个小框：顺手写一句这次的要求（可不填），已有笔记时同时确认替换。
  // 失败后重试再弹一次、带上次写的，不从错误条直接开始另一次会清掉新内容的生成。
  const [regenerateOpen, setRegenerateOpen] = useState(false);
  const [lastInstruction, setLastInstruction] = useState("");
  const replacingNotes = Boolean(notesContent?.trim()) || hasLocalEdits;
  function startGenerate(instruction: string) {
    setRegenerateOpen(false);
    setLastInstruction(instruction);
    rememberNoteInstruction(instruction);
    generate.mutate(instruction);
  }

  const shareLabels = useShareCardLabels();
  const obsidian = useObsidianAccess();
  // 「发送到 Obsidian」：送的是此刻编辑器里的内容；送完说清楚是新建还是更新了哪篇。
  const sendToObsidian: ExportItem = {
    label: t("export.sendToObsidian"),
    run: async () => {
      if (!editor || editor.isDestroyed) throw new Error(t("notes.editorUnavailable"));
      const result = await ipc.obsidian.sendNotes(videoId, tiptapToMarkdown(editor.getJSON()));
      return JSON.stringify(result);
    },
    doneMessage: (raw) => {
      const result = JSON.parse(raw) as ObsidianSendResult;
      let text = t(result.created ? "export.obsidianCreated" : "export.obsidianUpdated", {
        path: result.path,
      });
      if (result.attachments || result.slides) {
        text += t("export.obsidianAttachments", { images: result.attachments ?? 0, slides: result.slides ?? 0 });
      }
      if (result.images_dropped) text += t("export.obsidianImagesDropped");
      if (result.needs_vault) text += t("export.obsidianNeedsVault");
      return text;
    },
  };
  // 「从 Obsidian 导入复习卡」：读这一讲那篇里的 问题::答案，加进复习（同一题面不重复）。
  const importCardsFromObsidian: ExportItem = {
    label: t("export.importObsidianCards"),
    run: async () => JSON.stringify(await ipc.obsidian.importCards(videoId)),
    doneMessage: (raw) => {
      const result = JSON.parse(raw) as { path: string; added: number; skipped: number };
      void qc.invalidateQueries({ queryKey: qk.srs.countDue() });
      return t("export.obsidianCardsImported", {
        path: result.path,
        added: result.added,
        skipped: result.skipped,
      });
    },
  };
  const exportItems: ExportItem[] = [
    ...(obsidian.writable ? [sendToObsidian] : []),
    ...(obsidian.enabled ? [importCardsFromObsidian] : []),
    {
      label: "Markdown",
      run: () => {
        if (!editor || editor.isDestroyed) {
          return Promise.reject(new Error(t("notes.editorUnavailable")));
        }
        return ipc.export.notes(videoId, tiptapToMarkdown(editor.getJSON()));
      },
      mime: "text/markdown",
      saveAs: "notes.md",
    },
    {
      // Word：标题、列表、表格、图片都是 Word 自己的，公式双击能改；有脑图就附在最后一页。
      label: t("export.notesDocx"),
      run: () => {
        if (!editor || editor.isDestroyed) {
          return Promise.reject(new Error(t("notes.editorUnavailable")));
        }
        const { title } = shareCardHeader(qc, videoId, "");
        return exportNotesDocx(qc, videoId, editor.getJSON(), {
          title,
          mindmapHeading: t("shareCard.mindmapKind"),
        });
      },
      mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      saveAs: "notes.docx",
    },
    {
      // 讲义：A4 打印页，左边留装订线、打两个孔；桌面端打开后直接弹出打印框，存成 PDF。
      label: t("export.notesPrint"),
      run: () => {
        if (!editor || editor.isDestroyed) {
          return Promise.reject(new Error(t("notes.editorUnavailable")));
        }
        return ipc.export.notesPrint(videoId, editor.getHTML(), !isMobile());
      },
      mime: "application/pdf",
      saveAs: "notes-print.html",
    },
    {
      // 分享长图：按当前编辑器里的内容画，用户刚改的也算。
      label: t("export.notesImage"),
      run: () => {
        if (!editor || editor.isDestroyed) {
          return Promise.reject(new Error(t("notes.editorUnavailable")));
        }
        const canvas = renderNotesCard(
          shareCardHeader(qc, videoId, t("shareCard.notesKind")),
          tiptapToMarkdown(editor.getJSON()),
          shareLabels,
        );
        return saveShareCard(canvas, { videoId, fileName: t("shareCard.notesFile") });
      },
      mime: "image/png",
    },
  ];

  return (
    <div
      ref={rootRef}
      data-notes-root=""
      {...(showTimestamps ? {} : { "data-hide-timestamps": "" })}
      className="ca-notes-root relative flex h-full flex-col"
    >
      {(writeState.status === "error" ||
        (!notesQuery.isPending && !notesQuery.isError)) && (
        <>
          {/* 格式条贴键盘时离开文档流，留一块等高的位置，正文不会跟着上跳。 */}
          {docked && <div aria-hidden="true" className="flex-none" style={{ height: dock?.height ?? 0 }} />}
          <div
            ref={barRef}
            data-notes-bar=""
            data-docked={docked ? "" : undefined}
            className="ca-notes-bar relative flex flex-none items-center gap-2 border-b border-[var(--border-subtle)] py-1 pl-2 pr-3"
            style={dockStyle}
          >
            {editor && source !== null ? (
              <div className="ca-notes-source-bar flex min-w-0 flex-1 items-center gap-2">
                <span className="min-w-0 truncate text-[length:var(--fs-sm)] text-[var(--text-muted)]">{t("notes.source.heading")}</span>
                <Button type="button" variant="ghost" size="sm" onClick={exitSource} title={t("notes.source.backHint")}>
                  {t("notes.source.back")}
                </Button>
              </div>
            ) : editor ? (
              <NotesToolbar
                editor={editor}
                imageBusy={imageBusy}
                onInsertImages={(files) => insertImages(files)}
                onCaptureFrame={online ? undefined : captureFrame}
                onCaptureRegion={online ? undefined : captureRegion}
                moreActions={[
                  { icon: Search, label: t("notes.find.open"), onSelect: () => openFindRef.current(false) },
                  { icon: FileCode2, label: t("notes.source.open"), onSelect: enterSource },
                ]}
              />
            ) : (
              <span className="flex-1" />
            )}
            <div className="ca-notes-bar-end flex items-center gap-2">
              <span
                role="status"
                aria-live="polite"
                aria-atomic="true"
                className={`ca-notes-status flex-none text-xs ${
                  writeState.status === "error"
                    ? "text-[var(--status-err)]"
                    : "text-[var(--text-faint)]"
                }`}
              >
                {t(SAVE_STATUS_I18N[writeState.status])}
              </span>
              <NoteWordCount editor={editor} />
              {/* 记一笔、历史、铅笔批注、时间戳、导出、重新生成：放在格式条最右边，
                  不再悬浮在右下角压住正文和侧边索引标签。 */}
              <PanelActions
                inline
                leading={
                  <>
                    <button
                      type="button"
                      aria-label={t("notes.takeNote")}
                      title={t("notes.takeNoteTitle", { key: keyLabel(takeNoteKey, t) })}
                      onClick={() => useNoteCapture.getState().capture(videoId, usePlayer.getState().currentMs)}
                      className={inlineActionButtonClass}
                    >
                      <NotebookPen className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      aria-label={t("notes.history")}
                      title={t("notes.history")}
                      onClick={() => setHistoryOpen(true)}
                      className={inlineActionButtonClass}
                    >
                      <ArchiveRestore className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      aria-label={annotationCount > 0 ? t("notes.pencil.again") : t("notes.pencil.ask")}
                      title={annotationCount > 0 ? t("notes.pencil.again") : t("notes.pencil.ask")}
                      disabled={annotating || !editor}
                      onClick={() => annotate.mutate()}
                      className={inlineActionButtonClass}
                    >
                      {annotating ? <Loader2 className="h-4 w-4 animate-spin" /> : <PencilLine className="h-4 w-4" />}
                    </button>
                    {readVoices.length > 0 && (
                      <button
                        type="button"
                        aria-pressed={reading.speaking}
                        aria-label={reading.speaking ? t("notes.readAloud.stop") : t("notes.readAloud.start")}
                        title={reading.speaking ? t("notes.readAloud.stop") : t("notes.readAloud.hint")}
                        disabled={!editor}
                        onClick={() => (reading.speaking ? reading.stop() : reading.start())}
                        className={`${inlineActionButtonClass} aria-pressed:bg-[var(--accent-weak)] aria-pressed:text-[var(--accent-text)]`}
                      >
                        {reading.speaking ? <Square className="h-3.5 w-3.5" /> : <Volume2 className="h-4 w-4" />}
                      </button>
                    )}
                    <TimestampToggle />
                  </>
                }
                onRegenerate={() => setRegenerateOpen(true)}
                regenerating={generating}
                hasContent={Boolean(localDraft ?? notesContent) || hasLocalEdits}
                exportItems={
                  (notesQuery.isPending || notesQuery.isError) && !localDraft ? [] : exportItems
                }
              />
            </div>
          </div>
          {findOpen && editor && (
            <FindBar
              key={videoId}
              editor={editor}
              initialQuery={findOpen.query}
              withReplace={findOpen.replace}
              nonce={findOpen.nonce}
              onClose={() => setFindOpen(null)}
            />
          )}
        </>
      )}
      {generate.isError && (
        <ErrorNote
          className="mx-4 mt-3"
          error={generate.error}
          // 冲突说明首次确认后又有了新编辑；重试必须重新走覆盖确认，
          // 不能从错误条直接开始另一次会清掉新内容的生成。
          onRetry={() => setRegenerateOpen(true)}
        />
      )}
      <RegenerateNotesDialog
        open={regenerateOpen}
        onOpenChange={setRegenerateOpen}
        replacing={replacingNotes}
        initialInstruction={lastInstruction}
        onConfirm={startGenerate}
      />
      {writeState.error != null && (
        <ErrorNote
          className="mx-4 mt-3"
          error={writeState.error}
          onRetry={() => {
            void notesCoordinator.flush(videoId).catch(() => {});
          }}
        />
      )}
      {imageError != null && <ErrorNote className="mx-4 mt-3" error={imageError} />}
      <FrameCropDialog
        image={cropDraft?.image ?? null}
        busy={imageBusy}
        onCancel={() => setCropDraft(null)}
        onInsert={insertCrop}
      />
      {annotate.isError && <ErrorNote className="mx-4 mt-3" error={annotate.error} onRetry={() => annotate.mutate()} />}
      {/* 有没存的草稿照样能写，只在上面说一句；什么都没有时写在正中（见下面）。 */}
      {notesQuery.isError && localDraft && (
        <ErrorNote
          className="mx-4 mt-3"
          error={notesQuery.error}
          onRetry={() => void notesQuery.refetch()}
        />
      )}
      {dropAlert && (
        <div
          role="status"
          className="mx-4 mt-3 flex flex-none items-center gap-2 rounded-lg border border-[var(--status-warn,#d97706)]/40 bg-[var(--status-warn,#d97706)]/10 px-3 py-2 text-xs text-[var(--text-strong)]"
        >
          <span className="min-w-0 flex-1">{t("notes.dropAlert")}</span>
          <button
            type="button"
            className="ca-touch-44 flex-none rounded-md px-2 py-1 font-medium text-[var(--accent-text)] hover:bg-[var(--surface-card-hover)]"
            onClick={() => {
              editor?.commands.undo();
              setDropAlert(false);
            }}
          >
            {t("notes.dropUndo")}
          </button>
          <button
            type="button"
            className="ca-touch-44 flex-none rounded-md px-2 py-1 font-medium text-[var(--accent-text)] hover:bg-[var(--surface-card-hover)]"
            onClick={() => setHistoryOpen(true)}
          >
            {t("notes.viewHistory")}
          </button>
          <button
            type="button"
            aria-label={t("notes.dismissDropAlert")}
            className="ca-touch-44 grid h-6 w-6 flex-none place-items-center rounded-md text-[var(--text-muted)] hover:bg-[var(--surface-card-hover)]"
            onClick={() => setDropAlert(false)}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      <div
        ref={scrollerRef}
        aria-label={t("notes.scrollArea")}
        className="ca-panel-actions-clearance min-h-0 flex-1 overflow-y-auto"
        onScroll={rememberNotesScroll}
        onWheel={releaseRestorePin}
        onTouchStart={releaseRestorePin}
        onKeyDown={releaseRestorePin}
        onPointerDown={releaseRestorePin}
      >
        {notesQuery.isPending && !localDraft ? (
          <div className="p-4">
            <TextSkeleton lines={5} />
          </div>
        ) : notesQuery.isError && !localDraft ? (
          <LoadFailed error={notesQuery.error} onRetry={() => void notesQuery.refetch()} />
        ) : (
          <>
            {/* 空态引导：没有已存笔记、也没开始写时，提示可让 AI 生成。开始打字即消失。 */}
            {!localDraft && !hasLocalEdits && !notesContent?.trim() && (
              <div className="mx-4 mt-4 flex items-start gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-card)] p-4">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-[var(--text-strong)]">
                    {t("notes.emptyTitle")}
                  </p>
                  <p className="mt-1 text-xs leading-5 text-[var(--text-muted)]">
                    {t("notes.emptyDescription")}
                  </p>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    onClick={() => startGenerate("")}
                    disabled={generating}
                    className="ca-touch-44 mt-2 gap-1.5"
                  >
                    {generating ? t("notes.generating") : t("notes.generateNotes")}
                  </Button>
                  <div
                    role="group"
                    aria-label={t("notes.templates.label")}
                    className="mt-3 flex flex-wrap items-center gap-x-1 gap-y-1 text-xs text-[var(--text-muted)]"
                  >
                    <span className="mr-1">{t("notes.templates.label")}</span>
                    {NOTE_TEMPLATES.map((template) => (
                      <button
                        key={template}
                        type="button"
                        title={t(`notes.templates.${template}.hint`)}
                        onClick={() => applyTemplate(template)}
                        className="ca-touch-44 rounded-[var(--r-xs)] border border-[var(--border-subtle)] px-2 py-0.5 text-[var(--text-normal)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--surface-card-hover)]"
                      >
                        {t(`notes.templates.${template}.name`)}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
            {missingLink && (
              <p role="status" className="ca-callout mx-3 mb-2">
                <span className="min-w-0 flex-1">{t("notes.links.missing", { label: missingLink })}</span>
              </p>
            )}
            {obsidian.enabled && <ObsidianSyncNotice videoId={videoId} editor={editor} ready={loadedFor === videoId} />}
            <OnlineNotesMergeNotice
              video={selectedVideo?.id === videoId ? selectedVideo : undefined}
              ready={loadedFor === videoId}
            />
            {/* 纸张（横线、方格……）画在这层上：它随内容一起变高，格子跟着滚动。 */}
            {source === null && <NoteTabs editor={editor} scrollRef={scrollerRef} />}
            {source !== null && <MarkdownSourceView value={source} onChange={changeSource} onExit={exitSource} />}
            <div
              ref={sheetRef}
              hidden={source !== null}
              className="ca-paper-sheet"
              data-paper={notePaper}
              data-font={noteFont}
              data-annotated={annotationCount > 0 ? "" : undefined}
            >
              <EditorContent editor={editor} />
              <PencilMargin videoId={videoId} editor={editor} sheetRef={sheetRef} />
            </div>
            {source === null && (
              <LectureBacklinks
                courseId={courseId}
                videoId={videoId}
                onOpen={(link) =>
                  link.ms != null ? shell?.openVideoAt(link.video_id, link.ms) : shell?.openVideo(link.video_id)
                }
              />
            )}
          </>
        )}
      </div>
      {linkMenu.state && (
        <SuggestionPicker
          rect={linkMenu.state.rect}
          items={linkMenu.state.items.map((item) => ({
            key: `${item.kind}:${item.id}`,
            icon: item.kind === "video" ? <FileText className="h-4 w-4" aria-hidden /> : <Lightbulb className="h-4 w-4" aria-hidden />,
            label: item.label,
            hint: item.hint,
          }))}
          activeIndex={linkMenu.index}
          onHover={linkMenu.hover}
          onChoose={linkMenu.choose}
          label={t("notes.links.pickerLabel")}
          empty={
            linkMenu.state.query
              ? t("notes.links.noMatch", { query: linkMenu.state.query })
              : t("notes.links.nothingYet")
          }
        />
      )}
      {slashMenu.state && (
        <SuggestionPicker
          variant="commands"
          rect={slashMenu.state.rect}
          items={slashMenu.state.items.map((command) => ({
            key: command.id,
            icon: <SlashIcon id={command.id} />,
            label: command.label,
            shortcut: command.shortcut,
          }))}
          activeIndex={slashMenu.index}
          onHover={slashMenu.hover}
          onChoose={slashMenu.choose}
          label={t("notes.slash.label")}
        />
      )}
      {mathDraft && (
        <MathEditor
          key={`${mathDraft.pos ?? "new"}`}
          draft={mathDraft}
          onSubmit={applyMath}
          onCancel={() => {
            setMathDraft(null);
            editorRef.current?.commands.focus();
          }}
        />
      )}
      <NoteHistoryDialog
        videoId={videoId}
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        onRestore={(content) => {
          // 恢复是一次普通编辑：可以 ⌘Z 撤回，也照常自动保存（覆盖前的内容会再留一份底）。
          editor?.chain().focus().setContent(noteContentToDoc(content)).run();
          setDropAlert(false);
        }}
      />
    </div>
  );
}
