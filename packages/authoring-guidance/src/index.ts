import { readFileSync } from 'node:fs';
import { parseDocument } from 'yaml';
import { z } from 'zod';

/** Load packaged Skill bytes, including after recovery from a retained code
 * archive. Metadata and body share one source with the documentation reader. */
export function loadAuthoringSkill(url: URL, name: string) {
  return loadAuthoringSkillDocument(url, name).skill;
}

export function loadAuthoringSkillDocument(url: URL, name: string) {
  const text = readFileSync(url, 'utf8');
  if (Buffer.byteLength(text) > 64 * 1024) throw new Error('authoring_skill_too_large');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!match) throw new Error('authoring_skill_frontmatter_required');
  const parsed = parseDocument(match[1]!, { uniqueKeys: true });
  if (parsed.errors.length || parsed.warnings.length)
    throw new Error('authoring_skill_metadata_invalid');
  const frontmatter: unknown = parsed.toJS({ maxAliasCount: 0 });
  const metadata = z
    .object({
      name: z.literal(name),
      description: z.string().min(1),
      metadata: z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/) })
    })
    .parse(frontmatter);
  return {
    frontmatter,
    skill: {
      name: metadata.name,
      version: metadata.metadata.version,
      instruction: match[2]!.trim()
    }
  };
}
export const authoringSkills = {
  requirements: loadAuthoringSkill(
    new URL('../skills/authoring-requirements/SKILL.md', import.meta.url),
    'authoring-requirements'
  ),
  resources: loadAuthoringSkill(
    new URL('../skills/authoring-resources/SKILL.md', import.meta.url),
    'authoring-resources'
  ),
  evaluation: loadAuthoringSkill(
    new URL('../skills/authoring-evaluation/SKILL.md', import.meta.url),
    'authoring-evaluation'
  ),
  delivery: loadAuthoringSkill(
    new URL('../skills/authoring-delivery/SKILL.md', import.meta.url),
    'authoring-delivery'
  )
} as const;
export type AuthoringSkill = keyof typeof authoringSkills;
/** Shared by creation, optimization proposals and automatic draft repair. */
export const authoringLanguageGuidance =
  '默认使用简体中文：沟通、进度、需求摘要、名称与描述、生成的智能体和技能指令、测试输入与预期、优化理由及评价说明均使用中文。用户明确要求其他语言，或任务本身需要外语材料、翻译、原文引用时，按该要求处理相关内容，其余说明仍用中文。优化已有指令时保留其明确的语言要求，不因示例、旧指令或工具回执是英文就改用英文。代码、工具与协议标识、JSON 字段名和枚举值、URL、路径及必要的专有名词保持原样，不翻译或改写机器契约。';
export function authoringGuidance(...names: AuthoringSkill[]): string {
  return [
    authoringLanguageGuidance,
    ...names.map((name) => {
      const skill = authoringSkills[name];
      return `[${skill.name}@${skill.version}]\n${skill.instruction}`;
    })
  ].join('\n\n');
}
const items = z.array(z.string().trim().min(1).max(1000)).max(12);
export const authoringRequirementsSchema = z.strictObject({
  summary: z.string().trim().min(1).max(2000),
  constraints: items,
  openQuestions: items,
  declined: items,
  assumptions: items
});
export type AuthoringRequirements = z.infer<typeof authoringRequirementsSchema>;
