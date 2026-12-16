import { beforeEach, expect, it, vi } from 'vitest';
import type { InstalledSkillEntry } from '@keeco/contracts';
import {
  loadInstalledSessionAgents,
  sessionSkillCatalog,
  resolveSkillChoice,
  resolveSessionSkillSelections
} from './sessionSkillCatalog';

const api = vi.hoisted(() => ({
  standard: vi.fn(),
  installations: vi.fn(),
  installation: vi.fn(),
  detail: vi.fn(),
  sessionSelection: vi.fn()
}));
vi.mock('../../shared/api/client', () => ({ apiGet: api.standard }));
vi.mock('../../shared/api/pluginResources', () => ({ pluginResourcesApi: api }));
const installationId = '019f0000-0000-7000-8000-000000000003';
const pin = {
  skillId: '019f0000-0000-7000-8000-000000000001',
  revisionId: '019f0000-0000-7000-8000-000000000002',
  storeInstallationId: installationId
};
beforeEach(() => {
  vi.resetAllMocks();
  api.standard.mockResolvedValue({ data: [] });
  api.installations.mockResolvedValue([
    {
      id: installationId,
      itemId: 'different-catalog-item',
      desiredState: 'enabled',
      realizationState: 'ready',
      admissionOpen: true,
      owner: { kind: 'personal' }
    },
    { id: 'disabled', desiredState: 'disabled', realizationState: 'disabled', admissionOpen: false }
  ]);
  api.installation.mockResolvedValue({ actions: { useInSessionAvailable: true } });
  api.detail.mockResolvedValue({
    item: { id: 'different-catalog-item', kind: 'skill', name: '材料摘要', summary: '摘要' }
  });
  api.sessionSelection.mockResolvedValue({ skills: [pin] });
});

it.each([
  { skills: [{ skillId: pin.skillId, revisionId: pin.revisionId }] },
  { skills: [{ ...pin, storeInstallationId: '019f0000-0000-7000-8000-000000000099' }] },
  { skills: [pin, pin] }
])('refuses incomplete or substituted installation selections: %j', async (result) => {
  api.sessionSelection.mockResolvedValue(result);
  await expect(resolveSessionSkillSelections(installationId)).rejects.toThrow();
});

it('projects the complete backend selection and keeps all usable acquired revisions', () => {
  const other = { ...pin, skillId: '019f0000-0000-7000-8000-000000000008' };
  const catalog = sessionSkillCatalog({
    unavailable: ['standard'],
    data: [
      {
        name: 'Bundle',
        skillId: pin.skillId,
        state: 'active',
        source: {
          kind: 'published',
          installationId,
          itemId: 'catalog',
          publisher: 'Owner',
          enterprise: false
        },
        versions: [{ label: 'v1', selections: [pin, other] }]
      },
      {
        name: 'Superpowers',
        state: 'installed',
        skillId: other.skillId,
        source: { kind: 'community', sourceKey: 'public.https', remoteAssetId: 'repo' },
        versions: ['new', 'old'].map((revisionId) => ({
          label: revisionId,
          selections: [{ skillId: other.skillId, revisionId }]
        }))
      },
      {
        name: 'Disabled',
        state: 'unavailable',
        skillId: null,
        source: { kind: 'imported', remoteAssetId: 'file' },
        versions: []
      }
    ]
  });
  expect(catalog.unavailable).toBe('standard');
  expect(catalog.skills).toHaveLength(2);
  expect(catalog.skills[0]).toMatchObject({
    id: pin.skillId,
    storeInstallationId: installationId,
    selections: [pin, other]
  });
  expect(catalog.skills[1]).toMatchObject({
    id: other.skillId,
    latestRevisionId: 'new',
    availableRevisionIds: ['new', 'old']
  });
});
it('lets a person name only the skills that stand on their own', () => {
  const entry = (
    source: InstalledSkillEntry['source'],
    invocation?: InstalledSkillEntry['invocation']
  ) => ({
    name: 'Skill',
    state: 'active',
    skillId: null,
    source,
    ...(invocation ? { invocation } : {}),
    versions: [{ label: 'v1', selections: [{ skillId: 'skill', revisionId: 'revision' }] }]
  });
  const plugin = {
    kind: 'standard',
    installationId,
    packageId: 'package',
    packageKey: 'pdf-tools',
    memberKey: 'docx',
    slug: 'docx',
    publisher: { name: 'Documents' }
  } as const;
  const matching = entry(
    {
      ...plugin,
      packageKey: 'text-tools',
      memberKey: 'skill:summarize',
      slug: 'summarize'
    },
    { model: false, user: true }
  );
  expect(
    sessionSkillCatalog({
      unavailable: [],
      data: [
        entry({ ...plugin, packageKey: `local-skill-${'a'.repeat(32)}` }),
        entry({ ...plugin, memberKey: 'pptx', slug: 'pptx' }),
        entry({ ...plugin, memberKey: 'sheet', slug: 'sheet' }, { model: true, user: false }),
        { ...matching, origin: 'builtin' },
        { ...matching, origin: 'user' },
        entry({ kind: 'imported', remoteAssetId: 'file' }),
        entry({ kind: 'community', sourceKey: 'public.https', remoteAssetId: 'repo' }),
        entry({
          kind: 'published',
          installationId,
          itemId: 'catalog',
          publisher: 'Owner',
          enterprise: false
        })
      ]
    }).skills.map((skill) => skill.userInvocable)
  ).toEqual([true, false, false, true, false, true, true, true]);
});
it('rechecks a local selection only against the installed catalog and refuses a withdrawn version', async () => {
  api.standard.mockResolvedValue({ unavailable: [], data: [] });
  await expect(
    resolveSkillChoice({
      id: pin.skillId,
      latestRevisionId: pin.revisionId,
      name: 'Review',
      description: '',
      enterpriseProvided: false,
      status: 'active',
      latestRevisionStatus: 'ready',
      latestRevisionRevoked: false,
      userInvocable: true
    })
  ).rejects.toThrow();
  expect(api.standard).toHaveBeenCalledWith('/api/v1/skill/installed', { signal: undefined });
  expect(api.installations).not.toHaveBeenCalled();
});

it('keeps the original fixed Agent installation and revision for Session selection, and rejects mismatched authority', async () => {
  api.installation.mockResolvedValue({
    actions: { useInSessionAvailable: true },
    resource: {
      item: { id: 'different-catalog-item', kind: 'agent', name: '报告助手', summary: '摘要' },
      version: { label: '1.0' }
    }
  });
  const agent = {
    agentId: pin.skillId,
    agentInstallationId: installationId,
    agentInstallationRevisionId: pin.revisionId,
    skills: []
  };
  api.sessionSelection.mockResolvedValue(agent);
  const signal = new AbortController().signal;
  expect(await loadInstalledSessionAgents(signal)).toMatchObject([
    {
      id: pin.skillId,
      name: '报告助手',
      installationId,
      installationRevisionId: pin.revisionId,
      badge: '1.0'
    }
  ]);
  expect(api.installations).toHaveBeenCalledWith(signal, 'agent');
  expect(api.detail).not.toHaveBeenCalled();
  api.sessionSelection.mockResolvedValue({ ...agent, agentInstallationId: pin.revisionId });
  await expect(loadInstalledSessionAgents(signal)).rejects.toThrow('安装已变化');
});
