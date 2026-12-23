import { hostedSkillKey } from '@keeco/contracts';
import { readFileSync } from 'node:fs';
import { manifestMemberKey, parseManifest } from '@keeco/imports/manifest';
import { manifestResourceDisplay } from '@keeco/imports/manifest-assembly';
import { loadPackagedSkill } from '@keeco/imports/packaged-skill';

/** Native skill providers publish their declared members using their existing stable keys. */
export function hostedSkills(manifestUrl: URL, entry: string) {
  const { root, resources } = parseManifest(readFileSync(manifestUrl, 'utf8'));
  const parent = resources.get(root)!;
  return Object.entries(parent.spec.contains?.skills ?? {}).flatMap(([alias, ref]) => {
    const key = manifestMemberKey('skills', alias, ref, parent.metadata.namespace);
    const { metadata, spec } = resources.get(key)!;
    if (spec.hostEntry !== entry) return [];
    const skill = loadPackagedSkill(
      new URL(spec.path!, manifestUrl),
      spec.sourceName ?? metadata.name
    );
    return [
      {
        ...manifestResourceDisplay(metadata),
        key: hostedSkillKey(entry, skill.name),
        slug: skill.name,
        version: skill.version,
        instruction: skill.instruction
      }
    ];
  });
}
