import { record } from '@keeco/shared/pluginUI/callValues';
import type { CallPresentation } from '@keeco/shared/pluginUI/callPresentation';

export const skillsCalls: CallPresentation = {
  tools: {
    'skill.read': {
      category: 'read',
      skill: true,
      contents(_input, output) {
        const fields = record(output);
        if (fields) {
          output =
            typeof fields.text === 'string'
              ? fields.text
              : Array.isArray(fields.skills)
                ? { 可用技能数量: fields.skills.length }
                : undefined;
        }

        return { input: undefined, output };
      }
    },
    'skills-admin.get_skill_revision': {
      category: 'read',
      skill: true,
      label: '读取技能版本',
      preserveCategory: true,
      contents(_input, output) {
        // Version locators and content hashes belong to the retained receipt.
        // Render only instruction text actually returned by this revision read.

        const revision = record(record(output)?.revision);
        const instruction = record(revision?.manifest)?.instructionTemplate;
        if (typeof instruction === 'string') {
          output = instruction;
        } else if (revision) {
          const facts: Record<string, unknown> = {};
          if (typeof revision.revisionNumber === 'number')
            facts['平台版本'] = revision.revisionNumber;
          if (typeof revision.revoked === 'boolean') facts['已撤销'] = revision.revoked;
          output = Object.keys(facts).length ? facts : undefined;
        }

        return { input: undefined, output };
      }
    }
  }
};
