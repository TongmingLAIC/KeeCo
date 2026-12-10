import { boundedTestDatabase } from './helpers/bounded-test-database.js';
import { createDocumentContentStore } from '@keeco/document';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import {
  HostTokenSigner,
  SqlDocumentStore,
  documentDigest,
  zeroInvocationScope,
  type DocumentActor
} from '@keeco/document';
import { buildApp } from '../apps/api/src/app.js';

const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
const key = Buffer.from('document-membership-test-key-32bytes');
const password = 'document-person-password-123';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function world() {
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw new Error('Integration database required');
  const schema = `document_membership_${randomBytes(8).toString('hex')}`;
  const database = boundedTestDatabase(loaded.database, schema);
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  });
  const directory = await mkdtemp(join(tmpdir(), 'keeco-document-membership-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  await migrate(pool, resolve('migrations'), schema);
  const { app } = await buildApp(
    configSchema.parse({
      database,
      logging: { level: 'silent' },
      artifacts: { directory },
      document: { hostTokenKey: key.toString('base64'), hostTokenTtlMs: 120_000 },
      secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
    })
  );
  cleanup.push(() => app.close());
  const store = new SqlDocumentStore(
    postgresEngine(pool),
    createDocumentContentStore({ directory, s3: null })
  );
  const signer = new HostTokenSigner(key, 120_000);

  async function register(name: string) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: `${name}@example.test`, password }
    });
    expect(response.statusCode, response.body).toBe(201);
    const raw = response.headers['set-cookie'];
    const cookie = (Array.isArray(raw) ? raw[0]! : raw!).split(';')[0]!;
    const me = (await app.inject({ url: '/api/v1/me', headers: { cookie } })).json();
    const contexts = (
      await app.inject({ url: '/api/v1/account/contexts', headers: { cookie } })
    ).json();
    return {
      cookie,
      accountId: contexts.accountId as string,
      actor: { tenantId: me.tenantId as string, userId: me.id as string }
    };
  }
  async function document(actor: DocumentActor, documentId: string) {
    const content = Buffer.from(`owned by ${actor.userId}`);
    const digest = documentDigest(content);
    await store.commitBatch(actor, documentId, {
      expectedVersion: 0,
      revision: { id: documentId, version: 1, content, digest, format: 'markdown', sourceName: '' },
      proposals: [],
      receipt: { key: 'seed', digest, response: {} }
    });
    // Sign through the real capability implementation; this test exercises
    // callback authorization, not plugin admission or token issuance wiring.
    const token = signer.issue({
      actor,
      installationId: 'fixture-installation',
      turnId: 'fixture-turn',
      callId: 'fixture-call',
      grants: [],
      invocation: {
        ...zeroInvocationScope(),
        operation: 'inspect',
        effect: 'read',
        documentId,
        baseVersion: 1,
        baseDigest: digest
      },
      idempotencyKey: '',
      argumentsDigest: ''
    });
    const read = (overrides: Record<string, string> = {}) =>
      app.inject({
        url: `/host/v1/documents/${documentId}`,
        headers: { authorization: `Bearer ${token}`, ...overrides }
      });
    expect((await read()).statusCode).toBe(200);
    return { read, token, documentId, actor, content };
  }
  return { pool, app, store, signer, register, document };
}

describePg('Document Host live account and membership authority', () => {
  it.each(['leave', 'close'] as const)(
    'rejects already signed team capabilities after %s while retaining shared history',
    async (action) => {
      const { app, store, signer, register, document } = await world();
      const owner = await register('owner');
      const person = await register('person');
      const teamResponse = await app.inject({
        method: 'POST',
        url: '/api/v1/team-spaces',
        headers: { cookie: owner.cookie },
        payload: { name: 'Research' }
      });
      expect(teamResponse.statusCode, teamResponse.body).toBe(201);
      const team = teamResponse.json();
      const invitation = await app.inject({
        method: 'POST',
        url: `/api/v1/team-spaces/${team.id}/invitations`,
        headers: { cookie: owner.cookie },
        payload: {}
      });
      expect(invitation.statusCode, invitation.body).toBe(201);
      const accepted = await app.inject({
        method: 'POST',
        url: '/api/v1/team-spaces/invitations/accept',
        headers: { cookie: person.cookie },
        payload: { token: invitation.json().token }
      });
      expect(accepted.statusCode, accepted.body).toBe(200);
      const memberId = accepted.json().contextId as string;
      const shared = await document({ tenantId: team.id, userId: memberId }, 'shared-doc');
      const personal = await document(person.actor, 'personal-doc');
      const ownerDocument = await document(owner.actor, 'owner-doc');
      const write = (baseVersion: number, baseDigest: string) => {
        const idempotencyKey = `edit-${baseVersion}`;
        const content = Buffer.from(`version ${baseVersion + 1}`);
        const digest = documentDigest(content);
        const original = signer.resolveHostToken(shared.token);
        const token = signer.issue({
          ...original,
          idempotencyKey,
          argumentsDigest: digest,
          invocation: {
            ...original.invocation,
            operation: 'transact',
            effect: 'write',
            baseVersion,
            baseDigest
          }
        });
        return {
          digest,
          commit: () =>
            app.inject({
              method: 'POST',
              url: '/host/v1/documents/shared-doc/commit',
              headers: { authorization: `Bearer ${token}`, 'idempotency-key': idempotencyKey },
              payload: {
                expectedVersion: baseVersion,
                revision: {
                  version: baseVersion + 1,
                  content: content.toString('base64'),
                  digest,
                  format: 'markdown',
                  sourceName: ''
                },
                proposals: [],
                receipt: { key: idempotencyKey, digest, response: {} }
              }
            })
        };
      };
      const firstEdit = write(1, documentDigest(shared.content));
      const committed = await firstEdit.commit();
      expect(committed.statusCode, committed.body).toBe(200);
      const pendingEdit = write(2, firstEdit.digest);
      const changed = await app.inject({
        method: 'POST',
        url: action === 'leave' ? '/api/v1/account/contexts/leave' : '/api/v1/account/close',
        headers: { cookie: person.cookie },
        payload:
          action === 'leave'
            ? { contextId: memberId }
            : { currentPassword: password, confirmation: 'close-account' }
      });
      expect(changed.statusCode, changed.body).toBe(200);
      // Prove it is revocation, not expiration or deletion: signature remains
      // valid, and the shared document bytes and historical author still exist.
      expect(signer.resolveHostToken(shared.token).actor).toEqual(shared.actor);
      expect((await store.readDocument(shared.actor, shared.documentId, 1)).content).toEqual(
        shared.content
      );
      const denied = await shared.read({
        cookie: owner.cookie,
        'x-keeco-context': owner.actor.userId
      });
      expect(denied.statusCode, denied.body).toBe(403);
      expect(denied.json()).toEqual({ code: 'forbidden' });
      expect((await pendingEdit.commit()).statusCode).toBe(403);
      expect((await store.readDocument(shared.actor, shared.documentId, 0)).version).toBe(2);
      expect((await personal.read()).statusCode).toBe(action === 'leave' ? 200 : 403);
      expect((await ownerDocument.read()).statusCode).toBe(200);
    }
  );

  it('rechecks suspended accounts, users and tenants, and rejects mismatched or absent users', async () => {
    const { pool, app, signer, register, document } = await world();
    const person = await register('person');
    const other = await register('other');
    const owned = await document(person.actor, 'owned-doc');
    // Controlled persistent authority changes exercise each independent gate.
    const changes = [
      ['identity_accounts', person.accountId, 'disabled'],
      ['identity_users', person.actor.userId, 'archived'],
      ['identity_tenants', person.actor.tenantId, 'suspended']
    ] as const;
    for (const [table, id, status] of changes) {
      await pool.query(`UPDATE ${table} SET status=$2 WHERE id=$1`, [id, status]);
      const denied = await owned.read();
      expect(denied.statusCode, `${table}: ${denied.body}`).toBe(403);
      expect(signer.resolveHostToken(owned.token).actor).toEqual(person.actor);
      await pool.query(`UPDATE ${table} SET status='active' WHERE id=$1`, [id]);
      expect((await owned.read()).statusCode).toBe(200);
    }
    for (const actor of [
      { tenantId: person.actor.tenantId, userId: other.actor.userId },
      { tenantId: person.actor.tenantId, userId: 'missing-user' }
    ]) {
      const token = signer.issue({ ...signer.resolveHostToken(owned.token), actor });
      const denied = await app.inject({
        url: '/host/v1/documents/owned-doc',
        headers: { authorization: `Bearer ${token}` }
      });
      expect(denied.statusCode, denied.body).toBe(403);
    }
  });
});
