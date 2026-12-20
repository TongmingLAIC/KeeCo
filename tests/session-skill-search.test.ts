import { expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import type { InstalledSkillEntry } from '@keeco/contracts';
import { InMemorySkillStore, SkillService } from '@keeco/skills';
import { shippedSkillOffers } from '@keeco/plugins/composition/skill-offers';
import { SessionSkillProviders } from '@keeco/plugins/skills';
import { installedSessionSkillProvider } from '../apps/api/src/session-skill-providers.js';
import {
  sessionSkillItems,
  skillSearchItem,
  uninstalledSkillItems
} from '../apps/api/src/session-skill-search.js';
import { standardPluginCatalogEntry } from '../apps/api/src/standard-plugin-catalog-entry.js';

const skill: InstalledSkillEntry = {
  name: 'Brief',
  skillId: 'skill',
  state: 'active',
  source: {
    kind: 'published',
    itemId: 'brief',
    installationId: 'installation',
    enterprise: false,
    publisher: 'Publisher'
  },
  versions: [{ label: '1', selections: [{ skillId: 'skill', revisionId: 'revision' }] }]
};

it('offers a revision only for an enabled, model-invocable installed skill', () => {
  const [ready, disabled, unavailable] = sessionSkillItems({
    data: [
      skill,
      { ...skill, state: 'disabled', versions: [] },
      { ...skill, invocation: { model: false, user: true } }
    ],
    unavailable: []
  });
  expect(ready).toMatchObject({ status: 'ready', id: 'installation', revision: 'revision' });
  expect(disabled).toMatchObject({
    status: 'disabled',
    url: '/market/skills?plugin=resource%3Abrief'
  });
  expect(unavailable?.status).toBe('unavailable');
  expect(disabled?.revision).toBeUndefined();
  expect(unavailable?.revision).toBeUndefined();
});

it('keeps search-only metadata out of instruction reads, lookup and ordinary lists', async () => {
  const ctx = new Context();
  const service = new SkillService(new InMemorySkillStore());
  const read = vi.spyOn(service, 'readInstruction');
  const actor = { userId: 'user', tenantId: 'tenant' };
  const item = skillSearchItem({ ...skill, state: 'disabled', versions: [] });
  const provider = installedSessionSkillProvider(
    async () => ({ data: [], unavailable: [], unavailableItems: [item] }),
    () => service
  );
  const fiber = ctx.plugin({
    name: 'test-skill-search',
    apply(scope) {
      new SessionSkillProviders(scope);
      scope.sessionSkills.registerProvider('installed', provider);
    }
  });
  await fiber;
  try {
    const search = await ctx.sessionSkills.list(actor, { includeUnavailableItems: true });
    expect(sessionSkillItems(search)).toEqual([item]);
    expect(await ctx.sessionSkills.list(actor)).toEqual({ data: [], unavailable: [] });
    expect(await ctx.sessionSkills.get(actor, item.name, 'model')).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  } finally {
    await fiber.dispose();
  }
});

it('projects only uninstalled market members once and never copies their instructions', () => {
  const revision = shippedSkillOffers.find((offer) => offer.key === 'work-methods')!.agentPlugin;
  const entry = standardPluginCatalogEntry(revision, [], revision);
  const { packageKey } = revision;
  const product = { packageKey, revision, entry };
  const declared = entry.contents!.skills;
  const rows = uninstalledSkillItems([product, product]);
  expect(rows).toHaveLength(declared.length);
  expect(rows[0]).toMatchObject({
    status: 'not-installed',
    id: packageKey + '/' + declared[0]!.key
  });
  expect(JSON.stringify(rows)).not.toContain(declared[0]!.instruction.slice(0, 100));
  const installed: InstalledSkillEntry = {
    ...skill,
    source: {
      kind: 'builtin',
      packageKey,
      memberKey: declared[0]!.key,
      slug: 'brief',
      publisher: {}
    }
  };
  const others = uninstalledSkillItems([product], { data: [installed], unavailable: [] });
  expect(others.map((item) => item.id)).not.toContain(rows[0]!.id);
});
