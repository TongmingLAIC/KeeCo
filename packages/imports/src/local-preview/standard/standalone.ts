import { ASSET_I18N_NAMESPACE } from '@keeco/contracts';
import { sha256Hex } from '@keeco/contracts/sha256';
import { PLUGIN_SCHEMA } from './types.js';
import { parseAgentPluginPackage } from './package.js';
import { parseAgentSkill } from './skill.js';

/** Wrap only the supplied skill directory. Root scripts and plugin manifests inside it are skill assets. */
export function parseStandaloneSkillPackage(
  files: { path: string; content: Uint8Array }[],
  source?: string
) {
  const entry = files.find((file) => file.path === 'SKILL.md');
  if (!entry) throw new Error('缺少 SKILL.md。');
  let skill;
  try {
    skill = parseAgentSkill(entry.content);
  } catch (cause) {
    throw new Error('SKILL.md 无效。', { cause });
  }
  const key = sha256Hex(source ?? skill.name).slice(0, 32);
  const plugin = {
    $schema: PLUGIN_SCHEMA,
    name: 'local-skill-' + key,
    description: skill.metadata['description'],
    extensions: {
      [ASSET_I18N_NAMESPACE]: {
        i18n: { defaultLocale: 'en', translations: { en: { name: skill.name } } }
      }
    }
  };
  const parsed = parseAgentPluginPackage({
    market: 'agent-plugins',
    files: [
      {
        path: 'plugin.json',
        content: Uint8Array.from(new TextEncoder().encode(JSON.stringify(plugin)))
      },
      ...files.map((file) => ({ ...file, path: 'skills/' + skill.name + '/' + file.path }))
    ]
  });
  if (!parsed.ok || parsed.pkg.skills.length !== 1) throw new Error('技能目录无效。');
  return parsed.pkg;
}
