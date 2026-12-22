import { existsSync, readdirSync, realpathSync } from "node:fs";
import { expect, test } from "vitest";

// Codex reads .agents/skills and Claude Code reads .claude/skills.
// Without a link, a skill silently disappears from Claude Code.
test("Claude Code and Codex see the same skills", () => {
  const skills = readdirSync(".agents/skills");
  expect(readdirSync(".claude/skills").sort()).toEqual(skills.sort());
  for (const name of skills) {
    expect(existsSync(`.agents/skills/${name}/SKILL.md`), name).toBe(true);
    expect(realpathSync(`.claude/skills/${name}`)).toBe(realpathSync(`.agents/skills/${name}`));
  }
});
