import { expect, it } from 'vitest';
import Fastify from 'fastify';
import {
  AgentAuthoringService,
  WorkflowAuthoringService,
  WorkflowLifecycleService,
  WorkflowDebugService,
  WorkflowAuthorizationModeController,
  InMemoryAgentPlatformStore
} from '@keeco/agent-platform';
import { SkillHubClient } from '@keeco/skills';
import { localizedAssetField } from '@keeco/contracts';
import { registerAgentCenterRoutes } from '../apps/api/src/agent-center.js';
import { bundledPluginCatalog } from '../apps/api/src/bundled-plugin-catalog.js';
import { cordisAgentItems } from '../apps/api/src/cordis-plugin-views.js';
const i18n = {
  defaultLocale: 'en',
  translations: {
    en: {
      name: 'English name',
      description: 'English description',
      greeting: 'Hello',
      'suggestedQuestions.0': 'Help me'
    }
  }
};
it('retains create-time i18n in the authoritative draft', async () => {
  const store = new InMemoryAgentPlatformStore();
  const agents = new AgentAuthoringService(store);
  const { agent } = await agents.createAgent({
    tenantId: 't',
    actor: 'u',
    name: 'standard-agent',
    i18n
  });
  const workflows = new WorkflowAuthoringService(store);
  const { workflow } = await workflows.createWorkflow({
    tenantId: 't',
    actor: 'u',
    name: 'standard-workflow',
    i18n
  });
  expect.soft((await agents.getDraft('t', agent.id)).spec.metadata.i18n).toEqual(i18n);
  expect.soft((await workflows.getDraft('t', workflow.id)).spec.metadata.i18n).toEqual(i18n);
});
it('preserves conversation translations in the agent-center API', async () => {
  const app = Fastify();
  const now = new Date();
  registerAgentCenterRoutes(app, {
    resolveActor: () => ({ tenantId: 't', userId: 'u' }),
    service: {
      listAgents: async () => [
        { id: 'a', tenantId: 't', name: 'a', createdBy: 'u', createdAt: now, updatedAt: now }
      ]
    } as never,
    lifecycle: {
      listInstallations: async () => [{ agentId: 'a', status: 'installed' }],
      resolveInstalledConfig: async () => ({
        canonicalSpec: {
          metadata: { name: 'a' },
          conversation: { greeting: '标准问候', suggestedQuestions: ['标准问题'], i18n },
          dependencyRequirements: []
        }
      })
    } as never
  });
  try {
    const response = await app.inject({ url: '/api/self/v1/agent-center/agents' });
    expect(response.statusCode).toBe(200);
    expect(response.json().data[0].conversation.i18n).toEqual(i18n);
  } finally {
    await app.close();
  }
});
it('keeps upstream unified i18n in Hub search results', async () => {
  const client = new SkillHubClient({
    sources: [{ key: 'hub', origin: 'https://hub.example' }],
    credentials: { resolveApiKey: async () => null },
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    fetch: async () =>
      Response.json({
        code: { code: '0000' },
        bo: {
          rows: [
            {
              assetId: '0196e5f0-9abc-7abc-8def-0123456789ab',
              name: 'standard-skill',
              description: '标准描述',
              i18n
            }
          ],
          total: 1,
          current: 1
        }
      })
  });
  const result = await client.search('hub', {});
  expect(result.items[0]?.i18n).toEqual(i18n);
});
it('displays translated plugin summaries after projection as agent descriptions', () => {
  const doc = bundledPluginCatalog([
    { id: 'keeco-office', name: '@keeco/plugins/documents', active: true }
  ])[0]!;
  const view = cordisAgentItems([doc as never], [])[0]!;
  expect(localizedAssetField(view, 'description', 'en')).toBe(
    doc.product.i18n!.translations.en!.summary
  );
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteAgentPlatformStore } from '@keeco/agent-platform';
import { newEntityId } from '@keeco/ids';
import { registerAgentPlatformRoutes } from '../apps/api/src/agent-platform.js';
import { registerWorkflowRoutes } from '../apps/api/src/workflows.js';

it('round-trips HTTP create and draft saves through SQLite reopen, including idempotency and invalid input', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-i18n-roundtrip-'));
  let db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  let app = Fastify();
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const register = async () => {
    const store = await openSqliteAgentPlatformStore(db);
    registerAgentPlatformRoutes(app, {
      service: new AgentAuthoringService(store),
      resolveActor: () => actor
    });
    // Only authoring routes are exercised; lifecycle and execution dependencies are not invoked.
    registerWorkflowRoutes(app, {
      service: new WorkflowAuthoringService(store),
      lifecycle: new WorkflowLifecycleService(store),
      debug: new WorkflowDebugService(store),
      authorizationMode: new WorkflowAuthorizationModeController(),
      authorize: async () => false,
      resolveActor: () => ({ ...actor, sessionId: 'isolated', admin: false })
    });
  };
  const records: { kind: string; id: string; digest: string; version: number }[] = [];
  try {
    await register();
    for (const kind of ['agents', 'workflows']) {
      const body = { name: `standard-${kind}`, i18n, idempotencyKey: `i18n-${kind}` };
      const response = await app.inject({ method: 'POST', url: `/api/v1/${kind}`, payload: body });
      expect(response.statusCode, response.body).toBe(201);
      const record = response.json();
      expect(record.i18n).toEqual(i18n);
      const replay = await app.inject({ method: 'POST', url: `/api/v1/${kind}`, payload: body });
      expect(replay.statusCode).toBe(200);
      expect(replay.json().id).toBe(record.id);
      const conflict = await app.inject({
        method: 'POST',
        url: `/api/v1/${kind}`,
        payload: { ...body, i18n: { ...i18n, translations: { en: { name: 'Different' } } } }
      });
      expect(conflict.statusCode).toBe(409);
      const invalid = await app.inject({
        method: 'POST',
        url: `/api/v1/${kind}`,
        payload: { name: 'invalid', i18n: { translations: {} } }
      });
      expect(invalid.statusCode).toBe(400);
      const key = kind === 'agents' ? 'agentId' : 'workflowId';
      const url = `/api/v1/${kind}/draft?${key}=${record.id}`;
      const draft = (await app.inject({ url })).json();
      expect(draft.spec.metadata.i18n).toEqual(i18n);
      draft.spec.metadata.i18n.translations.fr = { name: 'Français' };
      const update = await app.inject({
        method: 'POST',
        url: `/api/v1/${kind}/draft/${kind === 'agents' ? 'update' : 'save'}?${key}=${record.id}`,
        payload: { expectedVersion: draft.version, spec: draft.spec }
      });
      expect(update.statusCode, update.body).toBe(200);
      records.push({
        kind,
        id: record.id,
        digest: update.json().digest,
        version: update.json().version
      });
    }
    await app.close();
    await db.close();
    db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    app = Fastify();
    await register();
    for (const record of records) {
      const key = record.kind === 'agents' ? 'agentId' : 'workflowId';
      const draft = (
        await app.inject({ url: `/api/v1/${record.kind}/draft?${key}=${record.id}` })
      ).json();
      expect(draft.digest).toBe(record.digest);
      expect(draft.version).toBe(record.version);
      expect(draft.spec.metadata.i18n.translations).toEqual({
        ...i18n.translations,
        fr: { name: 'Français' }
      });
    }
  } finally {
    await app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('preserves Hub tags and release notes and merges detail metadata without inventing another locale', async () => {
  const tag = {
    label: 'standard-tag',
    i18n: {
      defaultLocale: 'fr',
      translations: { fr: { label: 'Étiquette' }, en: { label: 'Tag' } }
    }
  };
  const releaseI18n = {
    defaultLocale: 'fr',
    translations: { en: { changelog: 'New version' }, fr: { changelog: 'Nouvelle version' } }
  };
  const client = new SkillHubClient({
    sources: [{ key: 'hub', origin: 'https://hub.example' }],
    credentials: { resolveApiKey: async () => null },
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    fetch: async (url) =>
      Response.json({
        code: { code: '0000' },
        bo: url.includes('/detail')
          ? {
              name: 'standard-skill',
              description: 'Standard description',
              catalogMetadata: {
                i18n: { defaultLocale: 'fr', translations: { fr: { name: 'Compétence' } } }
              },
              i18n,
              versions: [{ version: '1.0.0', i18n: releaseI18n }]
            }
          : { rows: [{ assetId: 'skill', name: 'standard-skill', i18n, tags: [tag] }] }
      })
  });
  expect((await client.search('hub', {})).items[0]?.tags).toEqual([tag]);
  const detail = await client.detail('hub', 'skill');
  expect(detail.name).toBe('standard-skill');
  expect(detail.i18n?.translations.fr?.name).toBe('Compétence');
  expect(detail.i18n?.translations.en).toEqual(i18n.translations.en);
  expect(detail.versions[0]?.i18n).toEqual(releaseI18n);
  expect(localizedAssetField(detail.versions[0], 'changelog', 'de')).toBe('Nouvelle version');
});

it('merges root i18n into an explicit spec without replacing its standard metadata', async () => {
  const store = new InMemoryAgentPlatformStore();
  const service = new AgentAuthoringService(store);
  // Display-name uniqueness: the second agent reuses this draft spec, so the
  // first agent must not own the spec's display name.
  const first = await service.createAgent({
    tenantId: 't',
    actor: 'u',
    name: 'first-name',
    i18n: { defaultLocale: 'fr', translations: { fr: { name: 'Français' } } }
  });
  const original = await service.getDraft('t', first.agent.id);
  // Display-name uniqueness: the second agent reuses this draft spec, so the
  // first agent renames its own draft before the second creation reuses it.
  await service.updateDraft({
    tenantId: 't',
    actor: 'u',
    agentId: first.agent.id,
    expectedVersion: original.version,
    spec: { ...original.spec, metadata: { ...original.spec.metadata, name: 'renamed-first' } }
  });
  const created = await service.createAgent({
    tenantId: 't',
    actor: 'u',
    name: 'record-name',
    spec: original.spec,
    i18n
  });
  const draft = await service.getDraft('t', created.agent.id);
  expect(draft.spec.metadata.name).toBe('first-name');
  expect(draft.spec.metadata.i18n).toEqual({
    ...i18n,
    translations: { fr: { name: 'Français' }, ...i18n.translations }
  });
  expect(original.spec.metadata.i18n?.defaultLocale).toBe('fr');
});

it('maps projection keys without changing source data or independent descriptions', async () => {
  const { projectAssetLocalization } = await import('@keeco/contracts');
  const source = {
    name: 'plugin',
    summary: 'Standard summary',
    i18n: {
      defaultLocale: 'en',
      translations: { en: { summary: 'English summary' }, fr: { summary: 'Résumé' } }
    }
  };
  const projected = projectAssetLocalization(source, { description: 'summary' });
  expect(localizedAssetField(projected, 'description', 'fr')).toBe('Résumé');
  expect(localizedAssetField(projected, 'description', 'ja')).toBe('English summary');
  expect(source.i18n.translations.en).toEqual({ summary: 'English summary' });
  const separate = projectAssetLocalization(
    { ...source, description: 'Independent description' },
    { description: 'summary' }
  );
  expect(localizedAssetField(separate, 'description', 'en')).toBe('Independent description');
});
