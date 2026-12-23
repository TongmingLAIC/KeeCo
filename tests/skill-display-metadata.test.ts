import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { expect, it } from 'vitest';
import { localizedAsset, localizedAssetTags } from '@keeco/contracts';
import { InMemorySkillStore, SkillService } from '@keeco/skills';
import { ensureExtendedSkillLibrary } from '@keeco/plugins/skills/library-content';
import { ensureRecommendedSkills } from '@keeco/plugins/office/scenario-skills';
import { codingSkillDefinitions } from '../packages/plugins/src/modules/coding/index.js';
import { meetingSkillDefinitions } from '../packages/plugins/src/modules/meeting/skills.js';

it('ships distinct display names, concise bilingual descriptions and categories for all 44 builtins', async () => {
  const service = new SkillService(new InMemorySkillStore());
  await ensureExtendedSkillLibrary(service, 'display-test');
  for (const id of [
    'document',
    'research',
    'analysis',
    'meeting',
    'project',
    'presentation'
  ] as const) {
    await ensureRecommendedSkills(service, 'display-test', { id, revision: 1 });
  }
  const catalog = await service.listSkills('display-test');
  expect(catalog).toHaveLength(28);
  const documents = [
    'skill-creator',
    'skill-optimizer',
    'agent-creator',
    'agent-optimizer',
    'authoring-requirements',
    'authoring-resources',
    'authoring-evaluation',
    'authoring-delivery'
  ].map((key) => {
    const folder = key.startsWith('authoring-')
      ? 'authoring-guidance'
      : `plugins/src/modules/authoring/${key}`;
    const source = readFileSync(
      new URL(`../packages/${folder}/skills/${key}/SKILL.md`, import.meta.url),
      'utf8'
    );
    const frontmatter = parse(/^---\n([\s\S]*?)\n---/.exec(source)![1]!);
    return {
      key,
      name: frontmatter.name as string,
      description: frontmatter.description as string,
      i18n: JSON.parse(frontmatter.metadata['cn.ac.tlaic.keeco.i18n'])
    };
  });
  const definitions = [
    ...catalog,
    ...codingSkillDefinitions,
    ...meetingSkillDefinitions,
    ...documents
  ];
  expect(definitions).toHaveLength(44);
  for (const definition of definitions) {
    const original = JSON.stringify(definition);
    for (const locale of ['zh-CN', 'en-US']) {
      const display = localizedAsset(definition, locale);
      expect(display.name, definition.key).not.toBe(definition.key);
      expect(display.description.length, definition.key).toBeGreaterThan(10);
      const tags = localizedAssetTags(definition, locale);
      expect(tags.length, definition.key).toBeGreaterThan(0);
      expect(tags.length, definition.key).toBeLessThanOrEqual(2);
      if (locale === 'en-US') {
        expect(display.description, definition.key).not.toMatch(/[\u4e00-\u9fff]/);
        expect(tags.map((tag) => tag.label).join(), definition.key).not.toMatch(/[\u4e00-\u9fff]/);
      } else expect(display.description.length, definition.key).toBeLessThan(80);
    }
    expect(JSON.stringify(definition)).toBe(original);
  }
});
