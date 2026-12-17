import { readFileSync } from 'node:fs';
import { parseResourceIcon } from '@keeco/contracts';
import { importManifestPackage, skillInvocationMetadata } from '@keeco/imports';
import { parseManifest } from '@keeco/imports/manifest';
import type { StandardPackageSupply } from '@keeco/plugin-platform';

interface SkillOffer {
  key: string;
  scope(): Promise<'user'>;
  agentPlugin: StandardPackageSupply;
}

/** A distribution opts into data-only skill packages. No plugin code is imported at startup. */
export function readSkillOffers(packageFile: URL): SkillOffer[] {
  const { exports = {} } = JSON.parse(readFileSync(packageFile, 'utf8'));
  return Object.entries(exports).flatMap(([name, target]) => {
    if (!name.startsWith('./skill-offers/')) return [];
    const key = name.slice('./skill-offers/'.length);
    if (!/^[a-z0-9-]+$/.test(key) || target !== './src/modules/' + key + '/keeco.yaml')
      throw new Error('Invalid skill offer path: ' + name);
    try {
      const manifest = new URL(target, packageFile);
      const content = readFileSync(manifest);
      const { root, resources } = parseManifest(content.toString('utf8'));
      if (root !== 'Plugin/' + key) throw new Error('Unexpected skill offer root: ' + root);
      const paths = new Set<string>();
      for (const resource of resources.values()) {
        const icon = parseResourceIcon(resource.metadata.icon);
        if (icon && 'path' in icon) paths.add(icon.path);
        if (resource.kind === 'Skill') {
          const path = 'skills/' + resource.metadata.name + '/SKILL.md';
          if (resource.spec.path !== path)
            throw new Error('Unexpected skill path: ' + resource.spec.path);
          paths.add(path);
        }
      }
      const { supply } = importManifestPackage([
        { path: 'keeco.yaml', content },
        ...[...paths].map((path) => ({ path, content: readFileSync(new URL(path, manifest)) }))
      ]);
      if (
        supply.packageKey !== key ||
        !supply.components.length ||
        supply.components.some((part) => part.kind !== 'agent-skill')
      )
        throw new Error('Expected a skill-only package: ' + name);
      return [{ key, scope: async () => 'user' as const, agentPlugin: supply }];
    } catch (error) {
      // Some host distributions omit optional plugin assets. Never offer a partial release.
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
        return [];
      throw error;
    }
  });
}

export const shippedSkillOffers = readSkillOffers(
  new URL(import.meta.resolve('@keeco/plugins/package.json'))
);

export function shippedSkillDigest(packageKey: string, slug: string) {
  return shippedSkillOffers
    .find((offer) => offer.key === packageKey)
    ?.agentPlugin.files.find((file) => file.path === `skills/${slug}/SKILL.md`)?.digest;
}

/** Invocability describes an already authorized publication, never an installation grant. */
export function shippedSkillInvocation(
  revision: Pick<StandardPackageSupply, 'packageKey' | 'digest'>,
  componentId: string,
  sourceDigest: string
) {
  const shipped = shippedSkillOffers.find(
    ({ agentPlugin }) =>
      agentPlugin.packageKey === revision.packageKey && agentPlugin.digest === revision.digest
  )?.agentPlugin;
  const member = shipped?.components.find((part) => part.id === componentId);
  const file = member && shipped?.files.find((file) => file.path === member.descriptor.path);
  if (file && file.digest === sourceDigest)
    return skillInvocationMetadata(new TextDecoder().decode(file.content));
}
