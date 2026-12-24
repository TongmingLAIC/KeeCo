import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { PLUGIN_SCHEMA } from '@keeco/imports';
import { linkeeMemOffer } from '@keeco/plugins/memory/host/offer';
import {
  StandardPluginError,
  type StandardActor,
  type StandardPackageSupply,
  type StandardPluginService
} from '@keeco/plugin-platform';
import { registerStandardPluginRoutes } from '../apps/api/src/standard-plugin-import.js';
const path = '/api/v1/standard-plugins/imports';
const payload = {
  idempotencyKey: 'api-delivery',
  files: [
    {
      path: 'plugin.json',
      contentBase64: Buffer.from(
        JSON.stringify({ $schema: PLUGIN_SCHEMA, name: 'api-plugin', version: 'autumn' })
      ).toString('base64')
    }
  ]
};
const actor = {
  tenantId: 'trusted-tenant',
  subjectId: 'authenticated-user',
  subjectKind: 'user' as const
};
function stub(durability = 'postgres') {
  const calls = {
    durability,
    assertAction: vi.fn<StandardPluginService['assertAction']>().mockResolvedValue(undefined),
    listRevisions: vi.fn<StandardPluginService['listRevisions']>().mockResolvedValue([]),
    listInstallations: vi.fn(),
    canRemoveLocalFiles: vi.fn(() => false),
    updatablePackages: vi.fn<StandardPluginService['updatablePackages']>(),
    importPackage: vi.fn(async (_actor: StandardActor, supply: StandardPackageSupply) => ({
      packageId: 'durable-id',
      components: supply.components,
      originalVersion: supply.originalVersion
    })),
    install: vi.fn(async () => ({ id: 'installed' })),
    inspect: vi.fn(),
    enable: vi.fn(),
    disable: vi.fn(),
    upgrade: vi.fn(),
    revoke: vi.fn(),
    recover: vi.fn()
  };
  return { calls, service: calls as unknown as StandardPluginService };
}
describe('standard plugin thin API contract (persistence proven separately)', () => {
  it('reuses authorized installations and the public installation view for the directory', async () => {
    const app = Fastify();
    const { calls, service } = stub();
    const row = {
      installation: { id: 'mine', packageId: 'package', observedState: 'active' },
      revision: {
        packageKey: 'example',
        components: [
          { kind: 'model-service', descriptor: { declaration: { adapterModules: ['private'] } } }
        ]
      }
    };
    calls.listInstallations.mockResolvedValue([row]);
    registerStandardPluginRoutes(app, { service, resolveActor: () => actor });
    const endpoint = '/api/v1/standard-plugins/';
    try {
      const catalog = (await app.inject(endpoint + 'packages?include=installations')).json();
      expect(calls.listInstallations).toHaveBeenCalledExactlyOnceWith(actor);
      expect(catalog.installations).toEqual((await app.inject(endpoint + 'installations')).json());
      expect(catalog.installations[0].revision.components[0].descriptor.declaration).toEqual({});
      expect((await app.inject(endpoint + 'packages')).json()).not.toHaveProperty('installations');
    } finally {
      await app.close();
    }
  });
  it('probes only builtins with an authorized update candidate', async () => {
    const app = Fastify();
    const { calls, service } = stub();
    const available = vi.fn(async () => true);
    registerStandardPluginRoutes(app, {
      service,
      resolveActor: () => actor,
      builtins: [{ ...linkeeMemOffer, available }]
    });
    const updates = async () => (await app.inject('/api/v1/standard-plugins/updates')).json();
    try {
      for (const packageKeys of [[], ['other']]) {
        calls.updatablePackages.mockResolvedValueOnce(packageKeys);
        expect(await updates()).toEqual({ packageKeys });
      }
      expect(available).not.toHaveBeenCalled();
      const packageKeys = [linkeeMemOffer.agentPlugin.packageKey];
      calls.updatablePackages.mockResolvedValueOnce(packageKeys);
      expect(await updates()).toEqual({ packageKeys });
      expect(available).toHaveBeenCalledOnce();
      expect(calls.listRevisions).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
  it('refuses memory and unauthenticated contexts without persistence calls', async () => {
    for (const mode of ['memory', 'anonymous']) {
      const app = Fastify();
      const { calls, service } = stub(mode === 'memory' ? 'memory' : 'postgres');
      registerStandardPluginRoutes(app, {
        service,
        resolveActor: () => (mode === 'anonymous' ? null : actor)
      });
      try {
        const result = await app.inject({ method: 'POST', url: path, payload });
        expect(result.statusCode).toBe(mode === 'memory' ? 503 : 401);
        expect(calls.importPackage).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    }
  });
  it('returns a migration reason for a retired Bundle declaration before storing it', async () => {
    const app = Fastify();
    const { calls, service } = stub();
    registerStandardPluginRoutes(app, { service, resolveActor: () => actor });
    try {
      const result = await app.inject({
        method: 'POST',
        url: path,
        payload: {
          idempotencyKey: 'old-bundle',
          format: 'bundle',
          files: [
            {
              path: 'package.json',
              contentBase64: Buffer.from(
                JSON.stringify({
                  name: 'old-bundle',
                  version: '1.0.0',
                  keeco: {
                    runtime: { schemaVersion: 1, bundle: { patch: 'cordis.patch.yml' } },
                    plugin: {}
                  }
                })
              ).toString('base64')
            }
          ]
        }
      });
      expect(result.statusCode).toBe(400);
      expect(result.json().error).toMatchObject({
        code: 'invalid_package',
        reason: 'manifest_plugin_declaration_unsupported'
      });
      expect(calls.importPackage).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
  it('accepts only canonical bytes and trusted actor, preserving nonSemVer without body authority', async () => {
    const app = Fastify();
    const { calls, service } = stub();
    registerStandardPluginRoutes(app, { service, resolveActor: () => actor });
    try {
      for (const extra of [
        { tenantId: 'attacker' },
        { actor: { subjectId: 'admin' } },
        { trust: 'trusted' },
        { permissions: ['*'] },
        { root: '/tmp/untrusted' }
      ])
        expect(
          (await app.inject({ method: 'POST', url: path, payload: { ...payload, ...extra } }))
            .statusCode
        ).toBe(400);
      const result = await app.inject({ method: 'POST', url: path, payload });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({
        revision: { packageId: 'durable-id', originalVersion: 'autumn' },
        executable: false
      });
      expect(calls.importPackage.mock.calls[0]).toMatchObject([
        actor,
        {
          packageKey: 'api-plugin',
          originalVersion: 'autumn',
          files: [{ path: 'plugin.json', content: expect.any(Uint8Array) }]
        },
        'api-delivery',
        null,
        undefined,
        // The host records how the bytes arrived; the body never names a channel of its own.
        { channel: 'local' }
      ]);
      const malformed = {
        ...payload,
        files: [{ ...payload.files[0], contentBase64: 'garbage%%%' }]
      };
      expect((await app.inject({ method: 'POST', url: path, payload: malformed })).statusCode).toBe(
        400
      );
    } finally {
      await app.close();
    }
  });
  it('resolves a KeeCo manifest from the uploaded bytes before handing a revision to persistence', async () => {
    const app = Fastify();
    const { calls, service } = stub();
    registerStandardPluginRoutes(app, { service, resolveActor: () => actor });
    const contents = {
      'keeco.yaml':
        'apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata: {name: notes}\nspec: {contains: {skills: [brief]}}\n---\napiVersion: keeco.dev/v1alpha1\nkind: Skill\nmetadata: {name: brief, i18n: {en: {title: Meeting Brief}}}\nspec: {path: skills/brief/SKILL.md}',
      'skills/brief/SKILL.md':
        '---\nname: brief\ndescription: Meeting brief\n---\nPrepare an agenda.'
    };
    const files = Object.entries(contents).map(([path, text]) => ({
      path,
      contentBase64: Buffer.from(text).toString('base64')
    }));
    try {
      calls.assertAction.mockRejectedValueOnce(new StandardPluginError('unauthorized', 'denied'));
      const denied = await app.inject({
        method: 'POST',
        url: path,
        payload: { idempotencyKey: 'keeco-notes', files, checkForReplacement: true }
      });
      expect(denied.statusCode).toBe(403);
      expect(calls.assertAction).toHaveBeenCalledWith(actor, 'import', { packageKey: 'notes' });
      expect(calls.listRevisions).not.toHaveBeenCalled();
      expect(calls.importPackage).not.toHaveBeenCalled();
      for (const format of [undefined, 'keeco-manifest']) {
        const response = await app.inject({
          method: 'POST',
          url: path,
          payload: { format, idempotencyKey: 'keeco-notes', files }
        });
        expect(response.statusCode, response.body).toBe(200);
      }
      expect(calls.importPackage.mock.calls[0]).toMatchObject([
        actor,
        {
          packageKey: 'notes',
          components: [
            {
              id: 'skill:brief',
              descriptor: { display: { i18n: { translations: { en: { name: 'Meeting Brief' } } } } }
            }
          ]
        },
        'keeco-notes',
        null,
        undefined,
        { channel: 'local' }
      ]);
      const missing = await app.inject({
        method: 'POST',
        url: path,
        payload: { idempotencyKey: 'missing', files: files.slice(0, 1) }
      });
      expect(missing.statusCode).toBe(400);
      expect(missing.body).toContain('skills/brief/SKILL.md');
      expect(calls.importPackage).toHaveBeenCalledTimes(2);
      // Developing the package is the one thing a caller may say about where its bytes came from.
      const authored = await app.inject({
        method: 'POST',
        url: path,
        payload: {
          format: 'keeco-manifest',
          idempotencyKey: 'keeco-authored',
          files,
          checkForReplacement: true,
          authored: true
        }
      });
      expect(authored.statusCode, authored.body).toBe(200);
      expect(calls.listRevisions).toHaveBeenCalledWith(actor);
      expect(calls.importPackage).toHaveBeenLastCalledWith(
        actor,
        expect.anything(),
        'keeco-authored',
        null,
        undefined,
        { channel: 'authored' }
      );
    } finally {
      await app.close();
    }
  });
  it('requires explicit upgrade target and delegates CAS/revocation with trusted actor', async () => {
    const app = Fastify();
    const { calls, service } = stub();
    registerStandardPluginRoutes(app, { service, resolveActor: () => actor });
    try {
      const base = '/api/v1/standard-plugins/installations/id';
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `${base}/upgrade`,
            payload: { expectedControlVersion: 4 }
          })
        ).statusCode
      ).toBe(400);
      await app.inject({
        method: 'POST',
        url: `${base}/upgrade`,
        payload: { expectedControlVersion: 4, targetPackageId: 'specific' }
      });
      expect(calls.upgrade).toHaveBeenCalledWith(actor, 'id', 4, 'specific');
      calls.revoke.mockRejectedValueOnce(new StandardPluginError('cas_conflict', 'stale'));
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `${base}/revoke`,
            payload: { expectedControlVersion: 3, reason: 'review' }
          })
        ).statusCode
      ).toBe(409);
      expect(calls.revoke).toHaveBeenCalledWith(actor, 'id', 3, 'review', undefined);
    } finally {
      await app.close();
    }
  });
});
