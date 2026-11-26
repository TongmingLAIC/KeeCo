import type { AgentPluginView, PluginAudience } from '@keeco/agent-platform';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { registerSessionPluginRoutes } from '../apps/api/src/session-plugins.js';
import type { CordisPluginDocument } from '../apps/api/src/cordis-plugin-catalog.js';
import { configSchema } from '@keeco/config';
import { buildApp } from '../apps/api/src/app.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const VIEW: AgentPluginView = {
  installationHandle: 'inst-1',
  packageKey: 'keeco.office',
  packageVersion: '1.2.3',
  pluginKey: 'plugin-office',
  displayName: 'Office',
  description: 'Office tools',
  projectionDigest: `sha256:${'a'.repeat(64)}`,
  policyReceiptDigest: `sha256:${'b'.repeat(64)}`,
  componentKey: 'office',
  componentKind: 'mcp_server',
  definitionRevisionDigest: `sha256:${'c'.repeat(64)}`,
  interfaceSchemaDigest: `sha256:${'d'.repeat(64)}`,
  operations: ['document.read', 'document.write'],
  protocol: 'builtin'
};

/** One live bundled-Office Cordis document backing VIEW's execution entry. */
const OFFICE_DOCUMENT: CordisPluginDocument = {
  schemaVersion: 'tlaic.plugin.display/v1' as const,
  product: {
    sourceNamespace: 'bundled',
    packageKey: 'office',
    name: 'Office',
    summary: '在 Document 中创建、检查和修改 Office 文件。',
    publisher: 'KeeCo',
    publisherOrigin: 'first-party' as const,
    distributionSource: 'bundled' as const,
    delivery: 'builtin-static' as const,
    sceneTags: ['文档', 'Office'],
    contracts: []
  },
  release: null,
  context: {
    kind: 'enterprise' as const,
    installation: 'installed' as const,
    health: 'available' as const,
    configuration: 'optional' as const
  },
  native: {
    installationId: 'inst-1',
    packageId: 'office',
    controlVersion: 1,
    desiredState: 'enabled',
    entryId: 'office'
  },
  actions: []
};

async function server(
  catalog: Parameters<typeof registerSessionPluginRoutes>[1]['catalog'],
  cordis?: Parameters<typeof registerSessionPluginRoutes>[1]['cordis']
) {
  const { default: Fastify } = await import('fastify');
  const app: FastifyInstance = Fastify({ logger: false });
  cleanup.push(() => app.close());
  registerSessionPluginRoutes(app, {
    catalog,
    ...(cordis !== undefined ? { cordis } : {}),
    workspaceId: 'workspace-1',
    resolveActor: () => ({ tenantId: 'tenant-1', userId: 'user-1' })
  });
  return app;
}

describe('collaboration plugin catalog route', () => {
  it('is registered by the API composition root on the canonical and frontend paths', async () => {
    const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
    cleanup.push(() => built.app.close());
    for (const url of ['/api/v1/collaboration-plugins', '/api/runtime/v1/collaboration-plugins']) {
      const response = await built.app.inject({ url });
      expect(response.statusCode).toBe(401);
    }
  });

  it('projects live plugin facts to the unchanged frontend contract on both paths', async () => {
    const audiences: PluginAudience[] = [];
    const app = await server(
      {
        async listPlugins(audience, limit) {
          audiences.push(audience);
          expect(limit).toBe(200);
          return [VIEW];
        }
      },
      async () => [OFFICE_DOCUMENT]
    );
    for (const url of ['/api/v1/collaboration-plugins', '/api/runtime/v1/collaboration-plugins']) {
      const response = await app.inject({ url });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        items: [
          expect.objectContaining({
            id: 'plugin-office',
            cordisIdentity: 'cordis:bundled:office:inst-1',
            installationHandle: 'inst-1',
            installationControlVersion: 1,
            configurationScope: 'tenant',
            packageKey: 'office',
            pluginKey: 'plugin-office',
            contract: 'cordis.plugin',
            category: 'plugin',
            name: 'Office',
            availability: 'ready',
            configurationStatus: 'active',
            configurationRevision: VIEW.projectionDigest,
            selectable: true,
            abilities: [
              { id: 'document.read', kind: 'tool', effect: 'execute' },
              { id: 'document.write', kind: 'tool', effect: 'execute' }
            ]
          })
        ]
      });
    }
    expect(audiences).toEqual([
      {
        tenantId: 'tenant-1',
        userId: 'user-1',
        workspaceIds: ['workspace-1'],
        includeAllScopes: false
      },
      {
        tenantId: 'tenant-1',
        userId: 'user-1',
        workspaceIds: ['workspace-1'],
        includeAllScopes: false
      }
    ]);
  });

  it('projects Cordis plugin displays with full-locale name and summary maps without failing closed', async () => {
    const app = await server(
      {
        async listPlugins() {
          return [];
        }
      },
      async () => [
        {
          ...OFFICE_DOCUMENT,
          product: {
            ...OFFICE_DOCUMENT.product,
            name: { 'zh-CN': '文件工具', 'en-US': 'Files', 'en-GB': 'Files UK' },
            summary: { 'zh-CN': '中文说明', 'en-GB': 'British summary' }
          } as unknown as CordisPluginDocument['product']
        }
      ]
    );
    const response = await app.inject({ url: '/api/runtime/v1/collaboration-plugins' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      items: [
        expect.objectContaining({
          packageKey: 'office',
          name: '文件工具',
          summary: '中文说明',
          i18n: {
            defaultLocale: 'zh-CN',
            translations: expect.objectContaining({
              'zh-CN': { name: '文件工具', description: '中文说明', summary: '中文说明' },
              'en-US': { name: 'Files' },
              'en-GB': {
                name: 'Files UK',
                description: 'British summary',
                summary: 'British summary'
              },
              en: { name: 'Files', description: 'British summary', summary: 'British summary' }
            })
          }
        })
      ]
    });
  });

  it('fails closed when the live catalog is not composed', async () => {
    const app = await server(null);
    const response = await app.inject({ url: '/api/v1/collaboration-plugins' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      error: { code: 'session_plugin_catalog_unavailable' }
    });
  });

  it('reports a failed live projection as unavailable instead of an empty plugin list', async () => {
    const app = await server(
      {
        async listPlugins() {
          throw new Error('private provider failure');
        }
      },
      async () => [OFFICE_DOCUMENT]
    );
    for (const url of ['/api/v1/collaboration-plugins', '/api/runtime/v1/collaboration-plugins']) {
      const response = await app.inject({ url });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({
        error: { code: 'session_plugin_catalog_unavailable' }
      });
      expect(response.body).not.toContain('private provider failure');
      expect(response.body).not.toContain('"items"');
    }
  });
});
