import type { AssistantSkill, AssistantSkillRef } from "@/lib/ipc";

/**
 * 「/」快捷指令：提问类带 prompt（填进输入框），动作类带 action（直接执行），
 * 用户自己定义的技能带 skill（挂到输入框上方，下一问按它的指令回答）。
 */
export interface SlashCommand {
  id: string;
  /** 输入「/」后跟着打的那个词，按它匹配。 */
  keyword: string;
  /** 英文、拼音首字母等别名，同样能匹配。 */
  aliases: string[];
  label: string;
  description: string;
  prompt?: string;
  action?: () => void;
  skill?: AssistantSkillRef;
}

/** 「/」菜单里技能那一行的说明：指令的第一行，太长截断。 */
export function skillSummary(instruction: string, max = 40): string {
  const firstLine = instruction.trim().split("\n")[0].trim();
  return firstLine.length > max ? `${firstLine.slice(0, max)}…` : firstLine;
}

/** 输入框里正在打的是不是一个快捷指令，是的话返回「/」后面那段。 */
export function slashQuery(input: string): string | null {
  const match = input.match(/^\/(\S*)$/);
  return match ? match[1] : null;
}

export function matchSlashCommands(commands: SlashCommand[], query: string): SlashCommand[] {
  const q = query.toLowerCase();
  if (!q) return commands;
  return commands.filter(
    (command) =>
      command.keyword.startsWith(q) ||
      command.label.toLowerCase().includes(q) ||
      command.aliases.some((alias) => alias.startsWith(q)),
  );
}

type SlashCommandSpec = Omit<SlashCommand, "label" | "description">;

/**
 * 面板里实际可用的指令。提问类只在有视频时出现（问的都是「这个视频」），
 * 「复制对话」要等至少有一轮完整问答。
 */
export function buildSlashCommands(
  t: (key: string) => string,
  {
    hasVideo,
    hasFinishedTurns,
    socratic = false,
    skills = [],
    onNewConversation,
    onCopyConversation,
    onToggleSocratic,
    onManageSkills,
  }: {
    hasVideo: boolean;
    hasFinishedTurns: boolean;
    socratic?: boolean;
    /** 用户自己定义的技能，排在最前面：是用户自己要的。 */
    skills?: AssistantSkill[];
    onNewConversation: () => void;
    onCopyConversation: () => void;
    onToggleSocratic?: () => void;
    /** 去设置里新建 / 修改技能。 */
    onManageSkills?: () => void;
  },
): SlashCommand[] {
  const own: SlashCommand[] = skills.map((skill) => ({
    id: `skill:${skill.id}`,
    keyword: skill.name,
    aliases: [skill.name.toLowerCase()],
    label: skill.name,
    description: skillSummary(skill.instruction),
    skill: { name: skill.name, instruction: skill.instruction },
  }));
  const specs: SlashCommandSpec[] = [
    ...(hasVideo
      ? [
          { id: "summary", keyword: "总结", aliases: ["summary", "zj"], prompt: t("assistant.slash.summaryPrompt") },
          { id: "keypoints", keyword: "重点", aliases: ["key", "zd"], prompt: t("assistant.slash.keypointsPrompt") },
          { id: "quiz", keyword: "出题", aliases: ["quiz", "ct"], prompt: t("assistant.slash.quizPrompt") },
          { id: "explain", keyword: "解释", aliases: ["explain", "js"], prompt: t("assistant.slash.explainPrompt") },
          { id: "source", keyword: "出处", aliases: ["source", "cc"], prompt: t("assistant.slash.sourcePrompt") },
          { id: "note", keyword: "笔记", aliases: ["note", "bj"], prompt: t("assistant.slash.notePrompt") },
        ]
      : []),
    { id: "progress", keyword: "进度", aliases: ["progress", "jd"], prompt: t("assistant.slash.progressPrompt") },
    ...(onToggleSocratic
      ? [
          {
            id: socratic ? "guideOff" : "guide",
            keyword: "引导",
            aliases: ["guide", "socratic", "yd"],
            action: onToggleSocratic,
          },
        ]
      : []),
    { id: "new", keyword: "新对话", aliases: ["new", "xdh"], action: onNewConversation },
    ...(hasFinishedTurns
      ? [{ id: "copy", keyword: "复制对话", aliases: ["copy", "fz"], action: onCopyConversation }]
      : []),
    ...(onManageSkills
      ? [{ id: "skills", keyword: "技能", aliases: ["skill", "jn"], action: onManageSkills }]
      : []),
  ];
  return [
    ...own,
    ...specs.map((command) => ({
      ...command,
      label: t(`assistant.slash.${command.id}`),
      description: t(`assistant.slash.${command.id}Hint`),
    })),
  ];
}
