import { Context } from '@keeco/cordis';
import type { Principal } from '@keeco/contracts';
import { InMemoryDocumentStore } from '@keeco/document';
import { ComputeHost, OfficeService } from '@keeco/office';
import { deckFromTheme, officeThemePackage } from '@keeco/office-kernel';
import { firstPartyOfficeAuthorizer } from '@keeco/plugins/documents';
import { memoryOfficeTemplateCatalog } from '../packages/plugins/src/modules/office/template-catalog.js';
import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createOfficePluginToolInvoker,
  OFFICE_HTTP_INSTALLATION,
  type OfficeInvocationPort
} from '../apps/api/src/office-invoker.js';
import { PluginToolFailure, registerPluginToolRoutes } from '../apps/api/src/plugin-tools.js';
import { withTemplateLibrary } from '../apps/api/src/template-library-invoker.js';
import templates from '../packages/plugins/src/modules/templates/entry.js';
import { templateLibraryInstallation } from '../packages/plugins/src/modules/templates/public.js';

const actor = { tenantId: 'tenant', userId: 'member', ownerId: 'owner' };
const principal: Principal = {
  kind: 'local-owner',
  ownerId: actor.ownerId,
  deviceId: 'device',
  scope: { tenantId: actor.tenantId, userId: actor.userId },
  proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date().toISOString() }
};
const upload = { name: '周报', format: 'pptx', kind: 'template', attachmentId: 'attachment' };
const editor = { name: '周报', format: 'pptx', kind: 'template', documentId: 'document' };
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function library(identity: 'owner' | 'anonymous' | 'unresolved' = 'owner') {
  const context = new Context();
  cleanup.push(() => context.fiber.dispose());
  const plugin = context.plugin(templates);
  await plugin;
  const app = Fastify();
  cleanup.push(() => app.close());
  app.addHook('onRequest', async (request) => {
    if (identity === 'anonymous') return;
    if (identity === 'unresolved') {
      Object.assign(request, {
        sessionPrincipal: { user: { id: actor.userId, tenantId: actor.tenantId } }
      });
      return;
    }
    request.localActor = actor;
    Object.assign(request, { keecoPrincipal: principal });
  });
  const invoke = vi.fn<OfficeInvocationPort['invokeWithContext']>().mockResolvedValue({
    templates: [{ templateId: 'saved', revisionId: 'revision' }]
  });
  const office = createOfficePluginToolInvoker({ invokeWithContext: invoke });
  const assertCurrent = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const withCommit = vi.fn(async (run: () => Promise<unknown>) => run());
  const authorize = vi.fn<Parameters<typeof withTemplateLibrary>[2]>().mockResolvedValue({
    assertCurrent,
    withCommit
  });
  registerPluginToolRoutes(app, { invoker: withTemplateLibrary(context, office, authorize) });
  const post = (tool: string, input: object, installation: string = templateLibraryInstallation) =>
    app.inject({
      method: 'POST',
      url: '/api/self/v1/plugins/' + encodeURIComponent(installation) + '/tools/' + tool,
      headers: { 'idempotency-key': 'upload-once' },
      payload: { input }
    });
  return { post, plugin, invoke, authorize, assertCurrent, withCommit };
}

it('delegates the personal upload with the original principal and idempotency key inside the installation guard', async () => {
  const { post, invoke, withCommit, assertCurrent } = await library();
  const response = await post('savetemplate', upload);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().result.templates).toEqual([
    { templateId: 'saved', revisionId: 'revision' }
  ]);
  expect(withCommit).toHaveBeenCalledOnce();
  expect(assertCurrent).toHaveBeenCalledBefore(invoke);
  const [context, operation, body, key] = invoke.mock.calls[0]!;
  expect(context).toMatchObject({
    installationId: OFFICE_HTTP_INSTALLATION,
    source: 'human',
    actor: { tenantId: actor.tenantId, userId: actor.userId },
    assertTemplateAccess: expect.any(Function),
    application: { kind: 'human', principal }
  });
  expect(operation).toBe('savetemplate');
  expect(JSON.parse(body)).toEqual(upload);
  expect(key).toBe('upload-once');
});

it.each([false, true])(
  'commits an uploaded presentation once only while authorized (revoked during import: %s)',
  async (revoke) => {
    const { post, invoke, assertCurrent } = await library();
    const catalog = memoryOfficeTemplateCatalog();
    const compute = new ComputeHost();
    cleanup.push(() => compute.dispose());
    const content = deckFromTheme(officeThemePackage('briefing'), '周报');
    const office = new OfficeService({
      store: new InMemoryDocumentStore(),
      templates: catalog,
      installationAuthorizer: firstPartyOfficeAuthorizer({
        installations: [OFFICE_HTTP_INSTALLATION]
      }),
      attachments: {
        read: async (owner, id) => {
          expect(owner).toMatchObject({ tenantId: actor.tenantId, userId: actor.userId });
          expect(id).toBe(upload.attachmentId);
          if (revoke)
            assertCurrent.mockRejectedValue(new PluginToolFailure(403, 'permission_denied'));
          return { name: '周报.pptx', content };
        },
        publish: async () => {
          throw new Error('unexpected publication');
        }
      },
      compute: (job, signal) => compute.run(job, signal)
    });
    invoke.mockImplementation(office.invokeWithContext.bind(office));
    const result = await post('savetemplate', upload);
    if (revoke) {
      expect(result.statusCode, result.body).toBe(403);
      expect(await catalog.list(actor, { source: 'personal' })).toHaveLength(0);
      return;
    }
    expect(result.statusCode, result.body).toBe(200);
    const [saved] = result.json().result.templates;
    expect(saved).toMatchObject({ name: '周报', format: 'pptx', manifestStatus: 'pending' });
    const retry = await post('savetemplate', upload);
    expect(retry.json().result.templates[0].revisionId).toBe(saved.revisionId);
    expect(await catalog.list(actor, { source: 'personal' })).toHaveLength(1);
    expect(
      await catalog.list({ ...actor, userId: 'different-member' }, { source: 'personal' })
    ).toHaveLength(0);
  }
);

it('allows the same installation to preview, confirm and revoke a template revision', async () => {
  const { post, invoke } = await library();
  const revision = { templateId: 'saved', revisionId: 'revision' };
  expect((await post('previewtemplate', { template: revision })).statusCode).toBe(200);
  expect(
    (await post('confirmtemplate', { revisionId: revision.revisionId, purposes: [] })).statusCode
  ).toBe(200);
  expect((await post('revoketemplate', { revisionId: revision.revisionId })).statusCode).toBe(200);
  expect(invoke.mock.calls.map(([, operation]) => operation)).toEqual([
    'previewtemplate',
    'confirmtemplate',
    'revoketemplate'
  ]);
});

it.each([
  ['anonymous', 401],
  ['unresolved', 403]
] as const)('refuses an %s owner before inspecting the installation', async (identity, status) => {
  const { post, invoke, authorize } = await library(identity);
  expect((await post('savetemplate', upload)).statusCode).toBe(status);
  expect(authorize).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
});

it('rejects unsupported operations and upload fields before Office runs', async () => {
  const { post, invoke } = await library();
  expect((await post('create', {})).statusCode).toBe(404);
  for (const input of [
    editor,
    { ...upload, key: 'builtin.office.template.weekly.pptx' },
    { ...upload, ownerId: 'another' },
    { ...upload, kind: 'theme' },
    { ...upload, format: 'pdf' }
  ]) {
    expect((await post('savetemplate', input)).statusCode).toBe(400);
  }
  expect(invoke).not.toHaveBeenCalled();
});

it('blocks uploads through either installation after revocation and preserves document saves in Office', async () => {
  const { post, invoke, authorize } = await library();
  authorize.mockResolvedValue(null);
  expect((await post('savetemplate', upload)).statusCode).toBe(403);
  expect((await post('savetemplate', upload, OFFICE_HTTP_INSTALLATION)).statusCode).toBe(403);
  expect(invoke).not.toHaveBeenCalled();
  expect((await post('savetemplate', editor, OFFICE_HTTP_INSTALLATION)).statusCode).toBe(200);
  expect((await post('capabilities', {}, OFFICE_HTTP_INSTALLATION)).statusCode).toBe(200);
});

it('stops serving the library when its Cordis service retires', async () => {
  const { plugin, post, invoke } = await library();
  await plugin.dispose();
  expect((await post('listtemplates', {})).statusCode).toBe(503);
  expect((await post('savetemplate', upload, OFFICE_HTTP_INSTALLATION)).statusCode).toBe(503);
  expect(invoke).not.toHaveBeenCalled();
});

it('withholds results if the installation changes during the Office call', async () => {
  const { post, invoke, assertCurrent } = await library();
  invoke.mockImplementationOnce(async () => {
    assertCurrent.mockRejectedValue(new PluginToolFailure(403, 'permission_denied'));
    return { templates: [{ templateId: 'private-template' }] };
  });
  const response = await post('listtemplates', {});
  expect(response.statusCode).toBe(403);
  expect(response.body).not.toContain('private-template');
});
