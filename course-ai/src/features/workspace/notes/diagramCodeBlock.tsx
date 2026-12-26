import CodeBlock, { type CodeBlockOptions } from "@tiptap/extension-code-block";
import { closeHistory } from "@tiptap/pm/history";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Node as PMNode } from "@tiptap/pm/model";
import { createRoot, type Root } from "react-dom/client";
import i18n from "@/i18n";
import { parseDiagram } from "@/lib/diagram";
import { isMobile } from "@/lib/platform";
import { runnableLang } from "@/lib/runnableCode";
import { DiagramBlock } from "@/ui/DiagramBlock";
import type { RunOutput } from "@/ui/CodeRun";
import { NoteCodeRun } from "./NoteCodeRun";
import { hasNoImages, insertAfterCode, storeOutputImages } from "./runOutput";

const DIAGRAM = "diagram";
const editingKey = new PluginKey("noteDiagramEditing");

function isDiagram(node: PMNode) {
  return node.attrs.language === DIAGRAM;
}

export interface NoteCodeBlockOptions extends CodeBlockOptions {
  /** 现在编辑的是哪一讲的笔记：代码画出来的图插进笔记时，记到这一讲名下。 */
  getVideoId: () => string;
}

/**
 * 笔记里的代码块。语言是 diagram（助手回答存进来的示意图）时上面画图、源码收起来；
 * 光标进了这一块才把 JSON 源码露在图下面，改完离开就只剩图。点图把光标放进源码。
 * Python、JavaScript、SQL 在电脑上多一个「运行」，输出接在代码下面（`NoteCodeRun`）；别的语言照旧是 <pre><code>。
 */
export const NoteCodeBlock = CodeBlock.extend<NoteCodeBlockOptions>({
  addOptions() {
    return { ...this.parent!(), getVideoId: () => "" };
  },

  addProseMirrorPlugins() {
    const name = this.name;
    return [
      ...(this.parent?.() ?? []),
      // 光标所在的示意图块挂一个节点装饰，节点视图据此露出源码。
      new Plugin({
        key: editingKey,
        props: {
          decorations(state) {
            const { $from } = state.selection;
            for (let depth = $from.depth; depth > 0; depth -= 1) {
              const node = $from.node(depth);
              if (node.type.name !== name) continue;
              if (!isDiagram(node)) return null;
              const pos = $from.before(depth);
              return DecorationSet.create(state.doc, [
                Decoration.node(pos, pos + node.nodeSize, {}, { diagramEditing: true }),
              ]);
            }
            return null;
          },
        },
      }),
    ];
  },

  addNodeView() {
    const prefix = this.options.languageClassPrefix ?? "language-";
    const getVideoId = this.options.getVideoId;
    return ({ node: initial, editor, getPos, decorations: initialDecorations }) => {
      const diagram = isDiagram(initial);
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      pre.append(code);
      const setLanguage = (node: PMNode) => {
        const language = node.attrs.language as string | null;
        if (language) code.className = `${prefix}${language}`;
        else code.removeAttribute("class");
      };
      setLanguage(initial);

      const runs = diagram || isMobile() ? null : runnableLang(initial.attrs.language as string | null);
      const runsAs = (node: PMNode) => (isMobile() ? null : runnableLang(node.attrs.language as string | null));

      if (!diagram && !runs) {
        return {
          dom: pre,
          contentDOM: code,
          update(node) {
            // 改成了能跑的语言：换成带「运行」的那种视图。
            if (node.type !== initial.type || isDiagram(node) || runsAs(node)) return false;
            setLanguage(node);
            return true;
          },
        };
      }

      if (runs) {
        const dom = document.createElement("div");
        dom.className = "ca-note-code";
        const host = document.createElement("div");
        host.contentEditable = "false";
        host.className = "ca-note-code-run";
        dom.append(pre, host);
        let root: Root | null = createRoot(host);
        let current = initial;

        const at = () => (typeof getPos === "function" ? getPos() : undefined);
        /** 输出接在这块后面；已经接过就换成新的（能撤销）。 */
        const insert = async (output: RunOutput) => {
          const videoId = getVideoId();
          const stored = hasNoImages(output) ? output : await storeOutputImages(videoId, output);
          // 存图的时候换了一讲、删了这块代码：不插了，免得进了别的视频的笔记。
          if (!root || editor.isDestroyed || getVideoId() !== videoId) return;
          const pos = at();
          if (typeof pos !== "number") return;
          const { from, to, content } = insertAfterCode(editor.state.doc, pos + current.nodeSize, stored);
          editor
            .chain()
            // 单独算一步，不和刚打的字并在一起撤销。
            .command(({ tr }) => {
              closeHistory(tr);
              return true;
            })
            .insertContentAt({ from, to }, content)
            .run();
        };
        const before = () => {
          const pos = at() ?? 0;
          const codes: string[] = [];
          editor.state.doc.descendants((node, where) => {
            if (where >= pos) return false;
            if (node.type === current.type && runnableLang(node.attrs.language as string | null) === "sql")
              codes.push(node.textContent);
            return true;
          });
          return codes;
        };
        root.render(
          <NoteCodeRun
            lang={runs}
            getCode={() => current.textContent}
            getBefore={before}
            onInsert={editor.isEditable ? insert : undefined}
            onOpenChange={(open) => {
              if (open) dom.dataset.open = "";
              else dom.removeAttribute("data-open");
            }}
          />,
        );
        return {
          dom,
          contentDOM: code,
          update(node) {
            if (node.type !== initial.type || isDiagram(node) || runsAs(node) !== runs) return false;
            current = node;
            setLanguage(node);
            return true;
          },
          // 按钮、输入框里的点按和打字不归编辑器管。
          stopEvent: (event) => event.target instanceof globalThis.Node && host.contains(event.target),
          ignoreMutation(mutation) {
            if (mutation.type === "selection") return host.contains(mutation.target);
            return !code.contains(mutation.target);
          },
          destroy() {
            const last = root;
            root = null;
            window.setTimeout(() => last?.unmount(), 0);
          },
        };
      }

      const dom = document.createElement("div");
      dom.className = "ca-note-diagram";
      const preview = document.createElement("div");
      preview.contentEditable = "false";
      preview.className = "ca-note-diagram-preview";
      dom.append(preview, pre);
      let root: Root | null = createRoot(preview);
      let body: string | null = null;

      const render = (node: PMNode) => {
        if (node.textContent === body) return;
        body = node.textContent;
        const parsed = parseDiagram(body.trim());
        if (parsed.ok) dom.removeAttribute("data-invalid");
        else dom.dataset.invalid = "";
        preview.title = editor.isEditable ? i18n.t("diagram.editHint") : "";
        root?.render(
          parsed.ok ? (
            <DiagramBlock diagram={parsed.diagram} />
          ) : (
            <p className="ca-diagram-invalid">{i18n.t("diagram.invalid")}</p>
          ),
        );
      };
      const setEditing = (decorations: readonly Decoration[]) => {
        if (decorations.some((decoration) => decoration.spec?.diagramEditing)) dom.dataset.editing = "";
        else dom.removeAttribute("data-editing");
      };
      render(initial);
      setEditing(initialDecorations);

      // 点图：把光标放进源码开头，源码随之露出来。
      preview.addEventListener("mousedown", (event) => {
        if (!editor.isEditable || event.button !== 0) return;
        const pos = typeof getPos === "function" ? getPos() : undefined;
        if (typeof pos !== "number") return;
        event.preventDefault();
        editor.chain().focus().setTextSelection(pos + 1).run();
      });

      return {
        dom,
        contentDOM: code,
        update(node, decorations) {
          if (node.type !== initial.type || !isDiagram(node)) return false;
          render(node);
          setEditing(decorations);
          return true;
        },
        stopEvent(event) {
          return event.target instanceof globalThis.Node && preview.contains(event.target);
        },
        ignoreMutation(mutation) {
          if (mutation.type === "selection") return false;
          return !code.contains(mutation.target);
        },
        destroy() {
          const current = root;
          root = null;
          // 节点视图可能在 React 渲染途中被销毁，同步卸载会报警。
          window.setTimeout(() => current?.unmount(), 0);
        },
      };
    };
  },
});
