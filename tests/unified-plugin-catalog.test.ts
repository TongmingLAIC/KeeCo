import { describe, expect, it } from 'vitest';
import { officeScopeProfile, personalLocalProfile, platformProfile } from '@keeco/plugins';
import type { OfficeUseDatabase } from '@keeco/plugins/documents';
import { sessionPluginSelectionSchema } from '@keeco/contracts';
import type { ExecutionPrincipal } from '@keeco/agent-runtime';
import { createOfficeUseTarget } from '@keeco/plugins/documents';
import { bundledPluginCatalog } from '../apps/api/src/bundled-plugin-catalog.js';
import { cordisDisplayDocument } from '../apps/api/src/cordis-plugin-catalog.js';
import { cordisSessionItems, withSessionExecutions } from '../apps/api/src/cordis-plugin-views.js';
import { resolveSessionPlugins } from '../apps/api/src/cordis-session-binding.js';
import type { NativeTextOptions } from '../apps/api/src/cordis-native-text.js';

const documents = bundledPluginCatalog([
  { id: 'identity', name: '@keeco/identity', active: true },
  {
    id: 'office',
    name: '@keeco/plugins/documents',
    active: true,
    session: {
      entryId: 'office',
      name: '@keeco/plugins/documents',
      capabilities: ['office.use'],
      inject: ['sessionCapabilities'],
      provide: [],
      configurable: false
    }
  }
]);
const target = createOfficeUseTarget({ engine: {} as OfficeUseDatabase, invoke: async () => ({}) });
const capability = target.describeCapability!('office.use')!;
const principal: ExecutionPrincipal = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  subject: { kind: 'user', id: 'user' },
  source: 'http-session',
  delegatedBy: null
};

describe('shared store/session plugin admission', () => {
  it('uses the owning manifest for mentions across platform modules and shipped bundles', () => {
    const bundled = bundledPluginCatalog(
      [...platformProfile, ...personalLocalProfile, ...officeScopeProfile].map((row) => ({
        ...row,
        active: true
      }))
    );
    const items = cordisSessionItems(bundled);
    expect(Object.fromEntries(items.map((item) => [item.packageKey, item.at]))).toMatchObject({
      monitor: false,
      foundation: false,
      websearch: false,
      'keeco-creation': true,
      'knowledge-subscription': true,
      appweave: true,
      klein: true,
      meeting: true,
      office: true,
      memory: true
    });
  });

  it('shows only the localized operation copy without changing the executable selection', () => {
    const operation = '查看文档';
    const summary = '查看当前文档的内容。';
    const en = { operation: 'View document', summary: 'View the current document.' };
    const display = {
      provider: '文档',
      operation,
      summary,
      i18n: { defaultLocale: 'zh-CN', translations: { en: { ...en, provider: 'Documents' } } }
    };
    const tool = { ...capability, inputSchema: {}, description: 'Model instructions', display };
    const catalog = withSessionExecutions(documents, [], [tool]);
    const original = withSessionExecutions(
      documents,
      [],
      [{ ...tool, display: { ...display, operation: '读取文档' } }]
    );
    expect(catalog[1]!.sessionExecution?.version).toEqual(original[1]!.sessionExecution?.version);
    expect(cordisSessionItems(catalog)[1]!.abilities).toEqual([
      {
        id: tool.id,
        kind: 'tool',
        effect: 'execute',
        display: { operation, summary, i18n: { defaultLocale: 'zh-CN', translations: { en } } }
      }
    ]);
  });

  it('derives selection from a plugin-owned adapter without recognizing a product name', async () => {
    const renamed = documents.map((doc) => ({
      ...doc,
      product: {
        ...doc.product,
        packageKey: 'independent-app-' + doc.product.packageKey,
        name: 'Renamed application'
      }
    }));
    const catalog = withSessionExecutions(renamed, [], [capability]);
    const item = cordisSessionItems(catalog).find((item) => item.selectable)!;
    expect(item.selection).toMatchObject({
      cordis: { sourceNamespace: 'bundled', packageKey: 'independent-app-office' }
    });
    const tools = await resolveSessionPlugins(
      {} as NativeTextOptions,
      [target],
      principal,
      [{ ...item.selection!, operations: [...item.selection!.operations] }],
      async () => catalog
    );
    expect(tools[0]?.cordis?.packageKey).toBe('independent-app-office');
    await expect(
      resolveSessionPlugins(
        {} as NativeTextOptions,
        [target],
        principal,
        [
          {
            cordis: { sourceNamespace: 'bundled', packageKey: 'office' },
            operations: ['office.use#create']
          }
        ],
        async () => catalog
      )
    ).rejects.toThrow('Cordis 会话适配器不可用。');
  });
  it('exposes real Office operations without legacy package or installation rows', () => {
    const catalog = withSessionExecutions(documents, [], [capability]);
    const shop = catalog.map(cordisDisplayDocument);
    const chooser = cordisSessionItems(catalog);
    expect(shop.map((row) => row.context.admission === 'session_available')).toEqual(
      chooser.map((row) => row.selectable)
    );
    expect(chooser[0]).toMatchObject({
      selectable: false,
      availability: 'unavailable',
      abilities: []
    });
    expect(chooser[1]).toMatchObject({
      selectable: true,
      selection: { cordis: { sourceNamespace: 'bundled', packageKey: 'office' } }
    });
    expect(chooser[1]!.installationHandle).toBeUndefined();
    expect(chooser[1]!.abilities.map((operation) => operation.id)).toContain('office.use#create');
    expect(shop[1]).not.toHaveProperty('sessionExecution');
  });

  it('withdraws the same admission when the executor is absent, released or configuration is required', () => {
    for (const catalog of [
      withSessionExecutions(documents, [], []),
      withSessionExecutions(
        documents.map((doc) => ({
          ...doc,
          context: { ...doc.context, health: 'unavailable' as const }
        })),
        [],
        [capability]
      ),
      withSessionExecutions(
        documents.map((doc) => ({
          ...doc,
          context: { ...doc.context, configuration: 'required' as const }
        })),
        [],
        [capability]
      )
    ]) {
      expect(catalog.every((doc) => doc.context.admission !== 'session_available')).toBe(true);
      expect(
        cordisSessionItems(catalog).every((item) => !item.selectable && !item.abilities.length)
      ).toBe(true);
    }
  });

  it('seals the live executor version and selected operations and refuses stale or forged requests', async () => {
    const catalog = withSessionExecutions(documents, [], [capability]);
    const selection = {
      cordis: { sourceNamespace: 'bundled', packageKey: 'office' },
      operations: ['create']
    };
    const resolve = (operations: string[], rows = catalog) =>
      resolveSessionPlugins(
        {} as NativeTextOptions,
        [target],
        principal,
        [{ ...selection, operations }],
        async () => rows
      );
    expect(await resolve(['office.use#create'])).toEqual([
      expect.objectContaining({
        capability: 'office.use',
        capabilityVersion: capability.version,
        operations: ['create'],
        plugin: null
      })
    ]);
    await expect(
      resolve(['office.use#create'], withSessionExecutions(documents, [], []))
    ).rejects.toThrow('Cordis 会话适配器不可用。');
    await expect(resolve(['unknown'])).rejects.toThrow('Cordis 会话适配器不可用。');
    await expect(resolve(['office.use#create', 'office.use#create'])).rejects.toThrow(
      'Cordis 会话适配器不可用。'
    );
    // A Cordis plugin may be composed without granting model-facing operations.
    await expect(resolve([])).resolves.toEqual([]);
    expect(
      sessionPluginSelectionSchema.safeParse({ ...selection, installationId: 'fake' }).success
    ).toBe(false);
    expect(
      sessionPluginSelectionSchema.safeParse({ ...selection, builtinCapability: 'session.admin' })
        .success
    ).toBe(false);
  });
});
