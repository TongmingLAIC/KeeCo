import { expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import {
  isWithdrawnBuiltinPackage,
  localizedAssetField,
  releasePluginDeclaration,
  storedBuiltinPackageName
} from '@keeco/contracts';
import { parseAgentSkill } from '@keeco/imports';
import { readHostBundle } from '../apps/api/src/builtin-bundles.js';
import { linkeeMemOffer, previousLinkeeMemDigest } from '@keeco/plugins/memory/host/offer';
import { standardPluginCatalogEntry } from '../apps/api/src/standard-plugin-catalog-entry.js';

it('ships Linkee Community under a fresh installation identity', async () => {
  const bundle = await readHostBundle('linkee-community');
  expect(bundle.supply.packageKey).toBe('@keeco/plugins/linkee-community');
  expect(isWithdrawnBuiltinPackage(bundle.supply.packageKey)).toBe(false);
  const retired = '@keeco/plugins/lingji-community';
  expect(isWithdrawnBuiltinPackage(retired)).toBe(true);
  expect(storedBuiltinPackageName(retired)).toBe(retired);
});

it('reads an archived plugin declaration with a retired catalog section', async () => {
  const { supply } = await readHostBundle('appweave');
  const declaration = releasePluginDeclaration(supply)!;
  const archived = {
    ...supply,
    components: supply.components.map((part) =>
      part.kind === 'bundle-host'
        ? {
            ...part,
            descriptor: { ...part.descriptor, declaration: { ...declaration, section: 'lingji' } }
          }
        : part
    )
  };
  expect(releasePluginDeclaration(archived)?.capabilities).toEqual(declaration.capabilities);
  expect(standardPluginCatalogEntry(archived, []).section).toBeUndefined();
});

it('identifies the shipped native agent release without claiming an imported package of the same name', async () => {
  const bundle = await readHostBundle('codex');
  expect(standardPluginCatalogEntry(bundle.supply, [bundle]).externalAgentProvider).toBe('codex');
  expect(
    standardPluginCatalogEntry({ ...bundle.supply, digest: 'other' }, [bundle])
      .externalAgentProvider
  ).toBeUndefined();
});

it('uses the shipped plan artwork for its iconless revision', async () => {
  const archived = {
    packageKey: 'keeco-command-plan',
    digest: 'sha256:de831866761c4ecf68669d5435356597ad165192dc2de77c1d03ea6df199ec96',
    originalManifest: {},
    components: []
  };
  const artwork = await readFile(
    new URL(import.meta.resolve('@keeco/plugins/command-plan/icon.svg'))
  );
  expect(standardPluginCatalogEntry(archived, []).icon).toBe(
    'data:image/svg+xml;base64,' + artwork.toString('base64')
  );
  expect(standardPluginCatalogEntry({ ...archived, digest: 'other' }, []).icon).toBeUndefined();
});

it('attributes usage and documentation to the shipped release, not an imported namesake', async () => {
  const bundle = await readHostBundle('feishu');
  const entry = standardPluginCatalogEntry(bundle.supply, [bundle]);
  expect(entry).toMatchObject({
    hostKey: 'feishu',
    publisher: 'KeeCo',
    name: '飞书',
    section: 'apps',
    localizedTags: { 'zh-CN': ['日程', '通讯录'], en: ['Calendars', 'Directory'] },
    features: [{ key: 'feishu' }]
  });
  expect(localizedAssetField(entry, 'name', 'zh-CN')).toBe('飞书');
  expect(localizedAssetField(entry, 'name', 'en')).toBe('Feishu');
  expect(entry.documentationFiles?.some((file) => file.path === 'README.md')).toBe(true);
  const imported = standardPluginCatalogEntry(
    {
      ...bundle.supply,
      digest: 'sha256:' + 'a'.repeat(64),
      originalManifest: {
        name: bundle.supply.packageKey,
        description: '独立发布的插件',
        author: { name: 'Example' },
        privateSetting: 'never expose'
      }
    },
    [bundle]
  );
  expect(imported.publisher).toBe('Example');
  expect(imported.hostKey).toBeUndefined();
  expect(imported.documentationFiles).toBeUndefined();
  expect(imported.features).toHaveLength(0);
  expect(JSON.stringify(imported)).not.toContain('never expose');
});

it('displays the current brand for the archived memory package and preserves its manifest', () => {
  const archivedName = 'LinkeeMem'.replace('k', 'K');
  const revision = {
    packageKey: 'linkeemem',
    digest: previousLinkeeMemDigest,
    originalManifest: { keywords: [archivedName], description: archivedName },
    components: []
  };
  expect(standardPluginCatalogEntry(revision, [])).toMatchObject({
    tags: ['LinkeeMem'],
    localizedTags: { 'zh-CN': ['灵玑', '共享记忆'], en: ['LinkeeOS', 'Shared memory'] },
    summary: { 'zh-CN': 'LinkeeMem' }
  });
  expect(revision.originalManifest.keywords).toEqual([archivedName]);
  const references = standardPluginCatalogEntry(linkeeMemOffer.agentPlugin, []).references;
  expect(references?.map(({ url }) => url)).toEqual([
    'https://gitee.com/tlaic/LinkeeMem',
    'https://github.com/TongmingLAIC/LinkeeMem',
    'https://github.com/OpenDCAI/DataMind'
  ]);
  expect(standardPluginCatalogEntry(revision, []).references).toEqual(references);
  expect(
    standardPluginCatalogEntry({ ...revision, digest: 'imported' }, []).references
  ).toBeUndefined();
  expect(
    standardPluginCatalogEntry({ ...revision, packageKey: 'other' }, []).references
  ).toBeUndefined();
  expect(standardPluginCatalogEntry({ ...revision, digest: 'imported' }, []).tags).toEqual([
    archivedName
  ]);
  expect(
    standardPluginCatalogEntry({ ...revision, digest: 'imported' }, []).localizedTags
  ).toBeUndefined();
});

it('projects the LinkeeOS tags of all five shipped products', async () => {
  const bundles = await Promise.all(
    (['linkee-community', 'appweave', 'data', 'klein'] as const).map(readHostBundle)
  );
  for (const supply of [linkeeMemOffer.agentPlugin, ...bundles.map((bundle) => bundle.supply)]) {
    expect(standardPluginCatalogEntry(supply, bundles).localizedTags).toMatchObject({
      'zh-CN': expect.arrayContaining(['灵玑']),
      en: expect.arrayContaining(['LinkeeOS'])
    });
  }
});

it('projects the tools, Skills and library of the shipped KeeCo-Office revision', async () => {
  const { OFFICE_TOOLS, officeSkillDefinitions, officeManagement } =
    await import('@keeco/plugins/documents');
  const bundle = await readHostBundle('documents');
  const entry = standardPluginCatalogEntry(bundle.supply, [bundle]);
  expect(entry.name).toBe('Office');
  expect(entry.contents?.tools).toEqual(OFFICE_TOOLS.map((tool) => tool.name));
  expect(entry.contents?.skills.map((skill) => skill.key)).toEqual(
    officeSkillDefinitions.map((skill) => skill.key)
  );
  expect(
    entry.contents?.skills.every((skill) => skill.name['zh-CN'] && skill.summary['zh-CN'])
  ).toBe(true);
  expect(entry.contents?.skills).toContainEqual(
    expect.objectContaining({ key: 'builtin.office.report-pptx', slug: 'report-pptx' })
  );
  expect(entry.contents?.templateLibrary).toBe(officeManagement.href);
  expect(
    standardPluginCatalogEntry({ ...bundle.supply, digest: 'sha256:' + 'b'.repeat(64) }, [bundle])
      .contents
  ).toBeUndefined();
});

it('shows the Skills shipped in a matching host bundle', async () => {
  const bundle = await readHostBundle('klein');
  const entry = standardPluginCatalogEntry(bundle.supply, [bundle]);
  const file = bundle.supply.files.find((f) => f.path === 'skills/klein-compile/SKILL.md')!;
  const skill = parseAgentSkill(file.content, 'klein-compile');
  const author = bundle.supply.files.find((f) => f.path === 'skills/klein-author/SKILL.md')!;
  expect(entry.contents?.skills).toContainEqual(
    expect.objectContaining({
      key: 'skill:klein-author',
      instruction: parseAgentSkill(author.content, 'klein-author').body
    })
  );
  expect(entry.contents?.skills).toContainEqual(
    expect.objectContaining({
      key: 'skill:klein-compile',
      summary: expect.objectContaining({ 'zh-CN': skill.metadata['description'] }),
      instruction: skill.body
    })
  );
  expect(
    standardPluginCatalogEntry({ ...bundle.supply, digest: 'other' }, [bundle]).contents
  ).toBeUndefined();
});

it('publishes the individual instructions of the four shipped meeting skills', async () => {
  const { meetingSkillDefinitions } = await import('@keeco/plugins/meeting');
  const bundle = await readHostBundle('meeting');
  const entry = standardPluginCatalogEntry(bundle.supply, [bundle]);
  expect(entry.contents?.skills.map((s) => [s.key, s.instruction])).toEqual(
    meetingSkillDefinitions.map((s) => [s.key, s.instruction])
  );
  expect(entry.contents?.skills).toHaveLength(4);
  expect(entry.contents?.skills).toContainEqual(
    expect.objectContaining({ key: 'builtin.meeting.meeting-review', slug: 'meeting-review' })
  );
});

it('publishes the installed MCPWorkflow task and its operation', async () => {
  const { bundleLayout } = await import(
    new URL('../packages/plugins/src/modules/klein/compiler/bundle-layout.mjs', import.meta.url)
      .href
  );
  const manifest = bundleLayout(
    { key: 'example', name: 'Example', version: '1.0.0' },
    { id: 'records.create', description: 'Create a record' }
  )['package.json'];
  const entry = standardPluginCatalogEntry(
    { packageKey: 'example', digest: 'compiled', originalManifest: manifest, components: [] },
    []
  );
  expect(entry.features).toMatchObject([
    { key: 'run_workflow', name: { 'zh-CN': 'records.create' }, summary: { en: 'Create a record' } }
  ]);
});

it('isolates cached catalog entries across tenant-scoped packageId, assets and host metadata', async () => {
  const skillComponent = {
    id: 'skill:check',
    kind: 'agent-skill' as const,
    name: 'check',
    assetPaths: ['skills/check/SKILL.md'],
    descriptor: {}
  };
  const shared = {
    packageKey: 'tenant-scoped-pack',
    digest: 'sha256:' + 'c'.repeat(64),
    originalManifest: {
      name: 'Tenant Pack',
      icon: 'icon.svg'
    },
    components: [skillComponent]
  };
  const first = standardPluginCatalogEntry(
    {
      ...shared,
      packageId: 'pkg-tenant-a',
      assets: [
        { path: 'icon.svg', artifactId: 'art-icon-a', digest: 'd1', sizeBytes: 12 },
        { path: 'skills/check/SKILL.md', artifactId: 'art-doc-a', digest: 'd2', sizeBytes: 24 }
      ]
    },
    []
  );
  const second = standardPluginCatalogEntry(
    {
      ...shared,
      packageId: 'pkg-tenant-b',
      assets: [
        { path: 'icon.svg', artifactId: 'art-icon-b', digest: 'd1', sizeBytes: 12 },
        { path: 'skills/check/SKILL.md', artifactId: 'art-doc-b', digest: 'd2', sizeBytes: 24 }
      ]
    },
    []
  );
  expect(first.icon).toBe('/api/v1/standard-plugins/packages/pkg-tenant-a/icons/art-icon-a');
  expect(second.icon).toBe('/api/v1/standard-plugins/packages/pkg-tenant-b/icons/art-icon-b');
  expect(first.components[0]).toMatchObject({ documentArtifactId: 'art-doc-a' });
  expect(second.components[0]).toMatchObject({ documentArtifactId: 'art-doc-b' });

  const bundle = await readHostBundle('feishu');
  const hostA = standardPluginCatalogEntry(bundle.supply, [bundle]);
  const hostB = standardPluginCatalogEntry(bundle.supply, [
    { ...bundle, hostRequirement: 'desktop-host' }
  ]);
  expect(hostA.hostRequirement).toBeUndefined();
  expect(hostB.hostRequirement).toBe('desktop-host');

  // Identical digest (files/directories only) with differing manifest/components must not collide.
  const digestOnlyA = standardPluginCatalogEntry(
    {
      packageKey: 'bundle-projection',
      digest: 'sha256:' + 'e'.repeat(64),
      originalManifest: { name: 'First Bundle', description: 'First summary' },
      components: []
    },
    []
  );
  const digestOnlyB = standardPluginCatalogEntry(
    {
      packageKey: 'bundle-projection',
      digest: 'sha256:' + 'e'.repeat(64),
      originalManifest: { name: 'Second Bundle', description: 'Second summary' },
      components: []
    },
    []
  );
  const digestOnlyC = standardPluginCatalogEntry(
    {
      packageKey: 'bundle-projection',
      digest: 'sha256:' + 'e'.repeat(64),
      originalManifest: { name: 'First Bundle', description: 'First summary' },
      components: [skillComponent]
    },
    []
  );
  expect(digestOnlyA.name).toEqual({ 'zh-CN': 'First Bundle', en: 'First Bundle' });
  expect(digestOnlyB.name).toEqual({ 'zh-CN': 'Second Bundle', en: 'Second Bundle' });
  expect(digestOnlyB.components).toHaveLength(0);
  expect(digestOnlyC.components).toHaveLength(1);

  // Mutating a returned catalog entry must not corrupt future cache hits.
  digestOnlyA.components.push({
    id: 'tampered',
    kind: 'agent-skill',
    name: 'tampered',
    displayName: { 'zh-CN': 'tampered', en: 'tampered' },
    summary: { 'zh-CN': 'tampered', en: 'tampered' }
  });
  expect(
    standardPluginCatalogEntry(
      {
        packageKey: 'bundle-projection',
        digest: 'sha256:' + 'e'.repeat(64),
        originalManifest: { name: 'First Bundle', description: 'First summary' },
        components: []
      },
      []
    ).components
  ).toHaveLength(0);
});

it('clones oversize catalog entries that bypass the static entry cache', async () => {
  const { officeSkillDefinitions } = await import('@keeco/plugins/documents');
  const bundle = await readHostBundle('documents');
  const oversized = standardPluginCatalogEntry(
    {
      ...bundle.supply,
      assets: [
        {
          path: 'extra/' + 'a'.repeat(513 * 1024),
          artifactId: 'oversize-1',
          digest: 'sha256:' + 'c'.repeat(64),
          sizeBytes: 1
        }
      ]
    },
    [bundle]
  );
  expect(oversized.contents?.skills).toHaveLength(officeSkillDefinitions.length);
  oversized.contents?.skills.pop();

  const secondOversized = standardPluginCatalogEntry(
    {
      ...bundle.supply,
      assets: [
        {
          path: 'extra/' + 'a'.repeat(513 * 1024),
          artifactId: 'oversize-2',
          digest: 'sha256:' + 'c'.repeat(64),
          sizeBytes: 1
        }
      ]
    },
    [bundle]
  );
  expect(secondOversized.contents?.skills).toHaveLength(officeSkillDefinitions.length);
});
