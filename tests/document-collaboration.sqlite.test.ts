import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { SqliteDocumentStore, documentDigest } from '@keeco/document';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { setHostPluginEnabled, hostPluginBinding } from './helpers/host-plugin.js';

it('exposes durable document review state through the authenticated local owner routes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-document-review-'));
  const key = randomBytes(32);
  const config = configSchema.parse({
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_document_review'
    },
    logging: { level: 'silent' }
  });
  const bootHost = () =>
    startPersonalLocal(config, {
      admissionRuns: true,
      hostKey: {
        id: 'isolated-review',
        state: async () => 'available' as const,
        current: async () => ({ keyId: 'isolated-review', key }),
        historical: async () => null,
        close: async () => {}
      }
    });
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await bootHost();
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated-review' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_document_review=${boot.token}`
    };
    const created = await host.app.inject({
      method: 'POST',
      url: '/api/self/v1/plugins/deployment%3Akeeco.office.office/tools/create',
      headers: { ...headers, 'idempotency-key': newEntityId() },
      payload: { input: { format: 'docx', title: '本机批注验收' } }
    });
    expect(created.statusCode, created.body).toBe(200);
    const document = created.json();
    const url = `/api/v1/documents/${document.documentId}/collaboration`;
    const read = await host.app.inject({ url, headers });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toEqual({ revision: 0, state: { annotations: [], submitted: [] } });
    expect((await host.app.inject({ url, headers: { host: '127.0.0.1' } })).statusCode).toBe(401);

    const foreignActor = { tenantId: boot.owner.tenantId, userId: newEntityId() };
    const foreignId = newEntityId();
    const foreignBytes = Buffer.from('another owner document');
    const documents = new SqliteDocumentStore(host.runtime.context.sqliteDatabase);
    await documents.commitBatch(foreignActor, foreignId, {
      expectedVersion: 0,
      revision: {
        id: foreignId,
        version: 1,
        digest: documentDigest(foreignBytes),
        content: foreignBytes,
        format: 'docx',
        sourceName: 'foreign.docx'
      },
      proposals: [],
      receipt: { key: newEntityId(), digest: documentDigest(foreignBytes), response: {} }
    });
    expect(
      (await host.app.inject({ url: `/api/v1/documents/${foreignId}/collaboration`, headers }))
        .statusCode
    ).toBe(404);

    const selection = {
      documentId: document.documentId,
      version: document.version,
      digest: document.digest,
      format: 'docx',
      name: '本机批注验收.docx',
      label: '文档'
    };
    const prepared = await host.app.inject({
      method: 'POST',
      url: `${url}/annotation-drafts`,
      headers,
      payload: { selection, text: '继续修改这份文档' }
    });
    expect(prepared.statusCode, prepared.body).toBe(200);
    expect(prepared.json().id).toMatch(
      /^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/
    );
    const stale = await host.app.inject({
      method: 'POST',
      url: `${url}/annotation-drafts`,
      headers,
      payload: { selection: { ...selection, version: document.version + 1 }, text: '旧范围' }
    });
    expect(stale.statusCode).toBe(409);
    const state = { annotations: [prepared.json()], submitted: [] };
    const writes = await Promise.all(
      [1, 2].map(() =>
        host!.app.inject({ method: 'PATCH', url, headers, payload: { expectedRevision: 0, state } })
      )
    );
    expect(writes.map((result) => result.statusCode).sort()).toEqual([200, 409]);
    const secondWrite = await host.app.inject({
      method: 'PATCH',
      url,
      headers,
      payload: { expectedRevision: 1, state }
    });
    expect(secondWrite.statusCode, secondWrite.body).toBe(200);
    expect(secondWrite.json()).toEqual({ revision: 2 });

    const target = await host.app.inject({
      method: 'POST',
      url: '/api/self/v1/plugins/deployment%3Akeeco.office.office/tools/create',
      headers: { ...headers, 'idempotency-key': newEntityId() },
      payload: { input: { format: 'docx', title: '本机核对目标' } }
    });
    expect(target.statusCode, target.body).toBe(200);
    const { documentId, version, digest } = target.json();
    const watches = '/api/v1/documents/comparisons';
    const tracking = await host.app.inject({
      method: 'POST',
      url: watches,
      headers,
      payload: {
        references: [
          { selection, comparisonRole: 'source', intent: 'analyze', annotations: [] },
          {
            selection: { ...selection, documentId, version, digest },
            comparisonRole: 'target',
            intent: 'analyze',
            annotations: []
          }
        ]
      }
    });
    expect(tracking.statusCode, tracking.body).toBe(200);
    const { id } = tracking.json();
    const owners = await host.runtime.context.sqliteDatabase.query(
      'SELECT owner_kind,owner_id FROM office_comparison_watches WHERE id=?',
      [id]
    );
    expect(owners.rows).toEqual([{ owner_kind: 'local-owner', owner_id: boot.owner.ownerId }]);
    const current = await host.app.inject({ url: watches, headers });
    expect(current.json().items[0].heads).toHaveLength(2);
    const application = await hostPluginBinding(host, 'documents');
    await setHostPluginEnabled(host, application.installationId, false);
    expect((await host.app.inject({ url: watches, headers })).json().items).toEqual([
      { id, revision: 1, unavailable: true, references: [], heads: [] }
    ]);
    expect(
      (
        await host.app.inject({
          method: 'DELETE',
          url: watches + '/' + id,
          headers,
          payload: { expectedRevision: 1 }
        })
      ).json()
    ).toEqual({ id });
    const deniedWrite = await host.app.inject({
      method: 'PATCH',
      url,
      headers,
      payload: { expectedRevision: 2, state: { annotations: [], submitted: [] } }
    });
    expect([403, 503]).toContain(deniedWrite.statusCode);
    await setHostPluginEnabled(host, application.installationId, true);
    expect((await host.app.inject({ url, headers })).json()).toEqual({ revision: 2, state });

    await host.close();
    host = await bootHost();
    const restarted = await host.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-review'
    });
    expect(restarted.owner.ownerId).toBe(boot.owner.ownerId);
    const restored = await host.app.inject({
      url,
      headers: { ...headers, cookie: `isolated_document_review=${restarted.token}` }
    });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json()).toEqual({ revision: 2, state });
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
