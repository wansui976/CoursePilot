/**
 * 设置页「新建笔记放在哪」的预览：和后端 render_note_path 同样的拼法（变量值当一段名字清理，
 * 某段为空整段去掉，没写 .md 补上），用示例值拼一条给人看。真正的路径以后端为准。
 */
export const DEFAULT_NOTE_PATH_TEMPLATE = "CoursePilot/{course}/{title}.md";

function segment(value: string) {
  return value
    .replace(/[/\\:*?"<>|#^[\]]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 80);
}

export function previewNotePath(template: string, vars: Record<string, string>): string | null {
  const trimmed = (template ?? "").trim() || DEFAULT_NOTE_PATH_TEMPLATE;
  if (!trimmed.includes("{title}")) return null;
  const parts = trimmed
    .replace(/\\/g, "/")
    .split("/")
    .map((part) =>
      Object.entries(vars)
        .reduce((text, [name, value]) => text.split(`{${name}}`).join(segment(value)), part)
        .trim(),
    )
    .filter(Boolean);
  const path = parts.join("/");
  return path.toLowerCase().endsWith(".md") ? path : `${path}.md`;
}
