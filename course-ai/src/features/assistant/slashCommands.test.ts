import { describe, expect, it, vi } from "vitest";
import { buildSlashCommands, matchSlashCommands, skillSummary } from "./slashCommands";

const t = (key: string) => key;
const base = {
  hasVideo: true,
  hasFinishedTurns: false,
  onNewConversation: vi.fn(),
  onCopyConversation: vi.fn(),
};

describe("slashCommands 里的用户技能", () => {
  const skills = [
    { id: "s1", name: "Feynman", instruction: "用费曼法讲\n第二行不显示", created_at: 1, updated_at: 1 },
  ];

  it("用户技能排在最前面，带上名字和指令；说明只取第一行", () => {
    const commands = buildSlashCommands(t, { ...base, skills });
    expect(commands[0]).toMatchObject({
      id: "skill:s1",
      keyword: "Feynman",
      description: "用费曼法讲",
      skill: { name: "Feynman", instruction: "用费曼法讲\n第二行不显示" },
    });
  });

  it("按小写也能匹配到大小写混写的技能名", () => {
    const commands = buildSlashCommands(t, { ...base, skills });
    expect(matchSlashCommands(commands, "fey").map((command) => command.id)).toEqual(["skill:s1"]);
  });

  it("能管理技能时才出现「/技能」", () => {
    expect(buildSlashCommands(t, base).some((command) => command.id === "skills")).toBe(false);
    const onManageSkills = vi.fn();
    const manage = buildSlashCommands(t, { ...base, onManageSkills }).find((command) => command.id === "skills");
    manage?.action?.();
    expect(onManageSkills).toHaveBeenCalled();
  });

  it("太长的说明截断", () => {
    expect(skillSummary("字".repeat(50), 10)).toBe(`${"字".repeat(10)}…`);
  });
});
