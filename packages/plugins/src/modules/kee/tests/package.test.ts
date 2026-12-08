import { expect, it } from 'vitest';
import { canonicalizeSpec } from '@keeco/plugins/agents';
import { loadKeePackage } from '../index.js';

it('assembles a conversation Agent and the five bundled skills', () => {
  const pkg = loadKeePackage();
  const root = pkg.parts.get(pkg.root)!;
  expect(root.resource.metadata).toMatchObject({
    namespace: 'keeco',
    name: 'kee',
    version: '1.0.0'
  });
  if (root.asset.kind !== 'Agent' || !('definition' in root.asset))
    throw Error('Expected a bundled Agent definition');
  expect(root.asset.definition.graph.nodes).toEqual([]);
  expect(root.asset.definition).toMatchObject({ capabilityPolicy: 'session' });
  expect(canonicalizeSpec(root.asset.definition).digest).toMatch(/^sha256:/);
  expect(
    [...pkg.parts.values()]
      .flatMap(({ asset }) => (asset.kind === 'Skill' ? [asset.skill.name] : []))
      .sort()
  ).toEqual(['attention', 'daily-brief', 'follow-through', 'get-to-know', 'stand-in']);
});
