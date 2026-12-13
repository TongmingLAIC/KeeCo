import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { keeAttentionPrompt } from '@keeco/plugins/kee/skills/attention';
import attention from '../skills/attention/SKILL.md?raw';

const instruction = attention.replace(/^---[\s\S]*?\n---\s*/, '');
const attentionPrompts = [
  keeAttentionPrompt(instruction, true),
  keeAttentionPrompt(instruction, false)
];

export function keeTaskRequirementDraft(requirement: string) {
  const template = attentionPrompts.find(
    (prompt) => requirement === prompt || requirement.startsWith(prompt + '\n\n')
  );
  const summary = template ? interfaceCopy('核对需要你处理的事项，说明变化并附上来源链接。') : '';
  const text = template ? summary + requirement.slice(template.length) : requirement;
  return {
    text,
    toPrompt(edit: string) {
      if (edit === text) return requirement;
      if (!template || !edit.startsWith(summary)) return edit.trim();
      const extra = edit.slice(summary.length).trim();
      return extra ? template + '\n\n' + extra : template;
    }
  };
}

export function presentKeeTaskRequirement(requirement: string): string {
  return keeTaskRequirementDraft(requirement).text;
}
