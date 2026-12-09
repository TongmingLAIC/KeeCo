import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  DocumentError,
  HostTokenSigner,
  InMemoryDocumentStore,
  documentDigest,
  zeroGrant,
  zeroInvocationScope,
  type DocumentActor,
  type DocumentAttachment,
  type DocumentAttachments,
  type DocumentGrant,
  type HostClaims,
  type InvocationScope
} from '@keeco/document';
import { registerDocumentHostRoutes } from '../apps/api/src/document-host.js';
import { buildApp } from '../apps/api/src/app.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * P14 batch 2 contract: the /host/v1 callback surface (legacy
 * document/transport/http) — bearer host-token authorization, grant and
 * invocation narrowing, the commit pipeline with idempotent replay,
 * attachment publication binding, invocation verification, preview
 * validation, and the legacy {code} error envelope. Domain/store semantics
 * are covered by tests/document-authority.test.ts; this file proves the HTTP
 * adapter branch-for-branch.
 */

const KEY = 'document-host-test-key-≥16';
const actor: DocumentActor = { tenantId: 'tenant-1', userId: 'user-1' };

class StubAttachments implements DocumentAttachments {
  readonly stored = new Map<string, DocumentAttachment>();

  read(readActor: DocumentActor, id: string): Promise<DocumentAttachment> {
    const found = this.stored.get(`${readActor.tenantId}/${readActor.userId}/${id}`);
    if (!found)
      return Promise.reject(new DocumentError('document_not_found', 'document: not found'));
    return Promise.resolve(found);
  }

  publish(
    publishActor: DocumentActor,
    attachment: DocumentAttachment
  ): Promise<DocumentAttachment> {
    this.stored.set(`${publishActor.tenantId}/${publishActor.userId}/${attachment.id}`, attachment);
    return Promise.resolve({ ...attachment, content: Buffer.alloc(0) });
  }
}

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function hostApp(
  authorizeActor: (actor: DocumentActor) => Promise<boolean> = async () => true
): Promise<{
  app: FastifyInstance;
  store: InMemoryDocumentStore;
  attachments: StubAttachments;
  signer: HostTokenSigner;
}> {
  const store = new InMemoryDocumentStore();
  const attachments = new StubAttachments();
  const signer = new HostTokenSigner(KEY, 60_000);
  const app = Fastify({ logger: false });
  // Explicit authority fixture: wire-format tests below are independent of
  // identity. Production membership revocation is covered in the PG suite.
  registerDocumentHostRoutes(app, { store, attachments, tokens: signer, authorizeActor });
  await app.ready();
  cleanup.push(() => app.close());
  return { app, store, attachments, signer };
}

function scope(overrides: Partial<InvocationScope> = {}): InvocationScope {
  return { ...zeroInvocationScope(), ...overrides };
}

function claimsFor(
  signer: HostTokenSigner,
  invocation: InvocationScope,
  extras: Partial<HostClaims> = {}
): string {
  const claims: HostClaims = {
    actor,
    installationId: 'inst-1',
    turnId: 'turn-1',
    callId: 'call-1',
    grants: [],
    invocation,
    idempotencyKey: 'idem-1',
    argumentsDigest: documentDigest(Buffer.from('arguments', 'utf8')),
    ...extras
  };
  return signer.issue(claims);
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

async function seedDocument(
  store: InMemoryDocumentStore,
  documentId: string,
  content: string
): Promise<{ digest: string }> {
  const body = Buffer.from(content, 'utf8');
  const digest = documentDigest(body);
  await store.commitBatch(actor, documentId, {
    expectedVersion: 0,
    revision: {
      id: documentId,
      version: 1,
      content: body,
      digest,
      format: 'markdown',
      sourceName: ''
    },
    proposals: [],
    receipt: { key: 'seed', digest, response: { ok: true } }
  });
  return { digest };
}

describe('host authorization envelope', () => {
  it.each(['revoked', 'unavailable'] as const)(
    'rechecks live authority before every Host operation when %s',
    async (state) => {
      const checked: DocumentActor[] = [];
      const { app, signer } = await hostApp(async (subject) => {
        checked.push(subject);
        if (state === 'unavailable') throw new Error('private database failure');
        return false;
      });
      const token = claimsFor(signer, scope());
      const routes = [
        ['GET', '/attachments?id=attachment-1'],
        ['POST', '/attachments'],
        ['POST', '/invocations/verify'],
        ['POST', '/artifacts'],
        ['GET', '/documents/doc-1'],
        ['GET', '/documents/doc-1/proposals'],
        ['GET', '/documents/doc-1/receipts/idem-1'],
        ['POST', '/documents/doc-1/commit'],
        ['POST', '/documents/doc-1/preview']
      ] as const;
      for (const [method, path] of routes) {
        const response = await app.inject({
          method,
          url: `/host/v1${path}`,
          headers: bearer(token),
          ...(method === 'POST' ? { payload: {} } : {})
        });
        expect(response.statusCode, `${method} ${path}: ${response.body}`).toBe(
          state === 'revoked' ? 403 : 503
        );
        expect(response.json()).toEqual({
          code: state === 'revoked' ? 'forbidden' : 'document_unavailable'
        });
      }
      expect(checked).toEqual(routes.map(() => actor));
      // Invalid signatures never become identity lookups.
      expect(
        (await app.inject({ url: '/host/v1/documents/doc-1', headers: bearer('invalid') }))
          .statusCode
      ).toBe(401);
      expect(checked).toHaveLength(routes.length);
    }
  );

  it('rejects missing, malformed and invalid bearer tokens with 401', async () => {
    const { app } = await hostApp();
    for (const headers of [
      {},
      { authorization: 'token abc' },
      { authorization: 'Bearer has space.inside' },
      { authorization: 'Bearer invalid.token' }
    ]) {
      const response = await app.inject({ url: '/host/v1/documents/doc-1', headers });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ code: 'unauthorized' });
      expect(response.headers['cache-control']).toBe('no-store');
    }
  });

  it('narrows every document route to the sealed document identity', async () => {
    const { app, store, signer } = await hostApp();
    const { digest } = await seedDocument(store, 'doc-1', 'hello');
    const token = claimsFor(
      signer,
      scope({ operation: 'transact', effect: 'write', documentId: 'doc-1' })
    );
    const wrong = await app.inject({ url: '/host/v1/documents/doc-2', headers: bearer(token) });
    expect(wrong.statusCode).toBe(404);
    expect(wrong.json()).toEqual({ code: 'not_found' });

    const ok = await app.inject({ url: '/host/v1/documents/doc-1', headers: bearer(token) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      version: 1,
      digest,
      content: b64('hello'),
      format: 'markdown'
    });

    // A grant sealed for another document never widens the invocation path.
    const grant: DocumentGrant = {
      ...zeroGrant(),
      documentId: 'doc-2',
      version: 1,
      digest,
      format: 'markdown',
      endCharacter: 5
    };
    const grantToken = claimsFor(
      signer,
      scope({ operation: 'inspect', effect: 'read', documentId: 'doc-2' }),
      { grants: [grant] }
    );
    const denied = await app.inject({
      url: '/host/v1/documents/doc-1',
      headers: bearer(grantToken)
    });
    expect(denied.statusCode).toBe(404);
  });
});

describe('commit pipeline', () => {
  it('commits a new document, replays by receipt key and rejects key reuse', async () => {
    const { app, signer } = await hostApp();
    const token = claimsFor(
      signer,
      scope({
        operation: 'create',
        effect: 'write',
        documentId: 'doc-new',
        allowDocumentCreation: true
      })
    );
    const content = Buffer.from('brand new', 'utf8');
    const digest = documentDigest(content);
    const body = {
      expectedVersion: 0,
      revision: { version: 1, content: content.toString('base64'), digest, format: 'markdown' },
      receipt: {
        key: 'idem-1',
        digest: documentDigest(Buffer.from('receipt', 'utf8')),
        response: { done: true }
      }
    };
    const first = await app.inject({
      method: 'POST',
      url: '/host/v1/documents/doc-new/commit',
      headers: { ...bearer(token), 'idempotency-key': 'idem-1' },
      payload: body
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ receipt: body.receipt, replayed: false });

    const replay = await app.inject({
      method: 'POST',
      url: '/host/v1/documents/doc-new/commit',
      headers: { ...bearer(token), 'idempotency-key': 'idem-1' },
      payload: body
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ receipt: body.receipt, replayed: true });

    const reused = await app.inject({
      method: 'POST',
      url: '/host/v1/documents/doc-new/commit',
      headers: { ...bearer(token), 'idempotency-key': 'idem-1' },
      payload: {
        ...body,
        receipt: { ...body.receipt, digest: documentDigest(Buffer.from('other')) }
      }
    });
    expect(reused.statusCode).toBe(409);
    expect(reused.json()).toEqual({ code: 'idempotency_conflict' });
  });

  it('enforces the receipt key binding and strict body fields', async () => {
    const { app, signer } = await hostApp();
    const token = claimsFor(
      signer,
      scope({
        operation: 'create',
        effect: 'write',
        documentId: 'doc-new',
        allowDocumentCreation: true
      })
    );
    const content = Buffer.from('x', 'utf8');
    const body = {
      expectedVersion: 0,
      revision: {
        version: 1,
        content: content.toString('base64'),
        digest: documentDigest(content)
      },
      receipt: { key: 'idem-1', digest: documentDigest(Buffer.from('r')), response: {} }
    };
    const mismatchedHeader = await app.inject({
      method: 'POST',
      url: '/host/v1/documents/doc-new/commit',
      headers: { ...bearer(token), 'idempotency-key': 'other' },
      payload: body
    });
    expect(mismatchedHeader.statusCode).toBe(400);
    const wrongClaimsKey = await app.inject({
      method: 'POST',
      url: '/host/v1/documents/doc-new/commit',
      headers: { ...bearer(token), 'idempotency-key': 'not-the-claims-key' },
      payload: { ...body, receipt: { ...body.receipt, key: 'not-the-claims-key' } }
    });
    expect(wrongClaimsKey.statusCode).toBe(400);
    const unknownField = await app.inject({
      method: 'POST',
      url: '/host/v1/documents/doc-new/commit',
      headers: { ...bearer(token), 'idempotency-key': 'idem-1' },
      payload: { ...body, injected: true }
    });
    expect(unknownField.statusCode).toBe(400);
    expect(unknownField.json()).toEqual({ code: 'invalid_request' });
  });

  it('rejects commits outside the sealed operation and version', async () => {
    const { app, store, signer } = await hostApp();
    const { digest } = await seedDocument(store, 'doc-1', 'v1');
    // inspect (read) must never commit.
    const readToken = claimsFor(
      signer,
      scope({
        operation: 'inspect',
        effect: 'read',
        documentId: 'doc-1',
        baseVersion: 1,
        baseDigest: digest
      })
    );
    const content = Buffer.from('v2', 'utf8');
    const denied = await app.inject({
      method: 'POST',
      url: '/host/v1/documents/doc-1/commit',
      headers: { ...bearer(readToken), 'idempotency-key': 'idem-1' },
      payload: {
        expectedVersion: 1,
        revision: {
          version: 2,
          content: content.toString('base64'),
          digest: documentDigest(content)
        },
        receipt: { key: 'idem-1', digest: documentDigest(Buffer.from('r')), response: {} }
      }
    });
    expect(denied.statusCode).toBe(404);
    // transact against a stale expected version surfaces the CAS conflict.
    const writeToken = claimsFor(
      signer,
      scope({
        operation: 'transact',
        effect: 'write',
        documentId: 'doc-1',
        baseVersion: 1,
        baseDigest: digest
      })
    );
    const stale = await app.inject({
      method: 'POST',
      url: '/host/v1/documents/doc-1/commit',
      headers: { ...bearer(writeToken), 'idempotency-key': 'idem-1' },
      payload: {
        expectedVersion: 7,
        revision: {
          version: 8,
          content: content.toString('base64'),
          digest: documentDigest(content)
        },
        receipt: { key: 'idem-1', digest: documentDigest(Buffer.from('r')), response: {} }
      }
    });
    // expectedVersion 7 ≠ sealed baseVersion 1 → not_found before the store.
    expect(stale.statusCode).toBe(404);
  });

  it('supports the grant path: propose-only candidates against the review pin', async () => {
    const { app, store, signer } = await hostApp();
    const { digest } = await seedDocument(store, 'doc-1', 'v1');
    const grant: DocumentGrant = {
      ...zeroGrant(),
      documentId: 'doc-1',
      version: 1,
      digest,
      format: 'markdown',
      endCharacter: 2
    };
    const token = claimsFor(
      signer,
      scope({ operation: 'propose', effect: 'write', documentId: 'doc-1' }),
      { grants: [grant] }
    );
    const proposal = Buffer.from('candidate', 'utf8');
    const committed = await app.inject({
      method: 'POST',
      url: '/host/v1/documents/doc-1/commit',
      headers: { ...bearer(token), 'idempotency-key': 'idem-1' },
      payload: {
        expectedVersion: 1,
        proposals: [
          {
            id: 'prop-1',
            baseVersion: 1,
            digest: documentDigest(proposal),
            content: proposal.toString('base64'),
            metadata: {},
            status: 'pending'
          }
        ],
        receipt: { key: 'idem-1', digest: documentDigest(Buffer.from('r')), response: {} }
      }
    });
    expect(committed.statusCode).toBe(200);

    const proposals = await app.inject({
      url: '/host/v1/documents/doc-1/proposals',
      headers: bearer(token)
    });
    expect(proposals.statusCode).toBe(200);
    expect((proposals.json() as { proposals: unknown[] }).proposals).toHaveLength(1);

    // The grant alone cannot write a revision (no invoked transact).
    const content = Buffer.from('v2', 'utf8');
    const revisionWrite = await app.inject({
      method: 'POST',
      url: '/host/v1/documents/doc-1/commit',
      headers: { ...bearer(token), 'idempotency-key': 'idem-1' },
      payload: {
        expectedVersion: 1,
        revision: {
          version: 2,
          content: content.toString('base64'),
          digest: documentDigest(content)
        },
        receipt: { key: 'idem-1', digest: documentDigest(Buffer.from('r2')), response: {} }
      }
    });
    expect(revisionWrite.statusCode).toBe(404);
  });
});

describe('receipts, attachments and verification', () => {
  it('binds receipt reads to the call idempotency key', async () => {
    const { app, store, signer } = await hostApp();
    await seedDocument(store, 'doc-1', 'v1');
    const token = claimsFor(
      signer,
      scope({ operation: 'transact', effect: 'write', documentId: 'doc-1' })
    );
    const wrongKey = await app.inject({
      url: '/host/v1/documents/doc-1/receipts/other',
      headers: bearer(token)
    });
    expect(wrongKey.statusCode).toBe(404);
    const seeded = await app.inject({
      url: '/host/v1/documents/doc-1/receipts/seed',
      headers: bearer(token)
    });
    expect(seeded.statusCode).toBe(404); // claims key is idem-1, not seed
    const keyed = await app.inject({
      url: '/host/v1/documents/doc-1/receipts/idem-1',
      headers: bearer(token)
    });
    expect(keyed.statusCode).toBe(404); // no such receipt yet → store not_found
  });

  it('reads only sealed attachments and publishes only the sealed identity', async () => {
    const { app, attachments, signer } = await hostApp();
    attachments.stored.set(`${actor.tenantId}/${actor.userId}/att-1`, {
      id: 'att-1',
      name: 'a.bin',
      mediaType: 'application/octet-stream',
      content: Buffer.from('bytes', 'utf8')
    });
    const token = claimsFor(
      signer,
      scope({
        operation: 'open',
        effect: 'write',
        documentId: 'doc-1',
        attachmentIds: ['att-1'],
        publishAttachmentId: 'pub-1'
      })
    );
    const read = await app.inject({ url: '/host/v1/attachments?id=att-1', headers: bearer(token) });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({ id: 'att-1', content: b64('bytes') });

    const sealed = await app.inject({
      url: '/host/v1/attachments?id=att-2',
      headers: bearer(token)
    });
    expect(sealed.statusCode).toBe(404);

    const published = await app.inject({
      method: 'POST',
      url: '/host/v1/attachments',
      headers: { ...bearer(token), 'idempotency-key': 'pub-1' },
      payload: { id: 'pub-1', name: 'out.svg', mediaType: 'image/svg+xml', content: b64('<svg/>') }
    });
    expect(published.statusCode).toBe(200);
    expect(published.json()).toEqual({ id: 'pub-1', name: 'out.svg', mediaType: 'image/svg+xml' });

    const wrongId = await app.inject({
      method: 'POST',
      url: '/host/v1/attachments',
      headers: { ...bearer(token), 'idempotency-key': 'pub-2' },
      payload: { id: 'pub-2', name: 'out.svg', mediaType: 'image/svg+xml', content: b64('<svg/>') }
    });
    expect(wrongId.statusCode).toBe(400);
  });

  it('publishes an attachment beyond 20 MiB through the authorized HTTP route', async () => {
    const { app, attachments, signer } = await hostApp();
    const token = claimsFor(
      signer,
      scope({
        operation: 'export',
        effect: 'write',
        documentId: 'doc-1',
        publishAttachmentId: 'large-file'
      })
    );
    const content = Buffer.alloc(21 * 1024 * 1024, 65);
    const response = await app.inject({
      method: 'POST',
      url: '/host/v1/attachments',
      headers: { ...bearer(token), 'idempotency-key': 'large-file' },
      payload: {
        id: 'large-file',
        name: 'large.txt',
        mediaType: 'text/plain',
        content: content.toString('base64')
      }
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(
      attachments.stored
        .get(`${actor.tenantId}/${actor.userId}/large-file`)!
        .content.equals(content)
    ).toBe(true);
  });

  it('verifies invocation tokens strictly and forbids mismatches', async () => {
    const { app, signer } = await hostApp();
    const invocation = scope({ operation: 'transact', effect: 'write', documentId: 'doc-1' });
    const token = claimsFor(signer, invocation);
    const argumentsDigest = documentDigest(Buffer.from('arguments', 'utf8'));
    const ok = await app.inject({
      method: 'POST',
      url: '/host/v1/invocations/verify',
      headers: bearer(token),
      payload: { operation: 'transact', idempotencyKey: 'idem-1', argumentsDigest }
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      tenantId: actor.tenantId,
      actorId: actor.userId,
      operation: 'transact',
      effect: 'write',
      idempotencyKey: 'idem-1',
      argumentsDigest
    });

    const mismatch = await app.inject({
      method: 'POST',
      url: '/host/v1/invocations/verify',
      headers: bearer(token),
      payload: { operation: 'export', idempotencyKey: 'idem-1', argumentsDigest }
    });
    expect(mismatch.statusCode).toBe(403);
    expect(mismatch.json()).toEqual({ code: 'forbidden' });

    // JSON bodies arrive under any content type, like the legacy decoder.
    const plain = await app.inject({
      method: 'POST',
      url: '/host/v1/invocations/verify',
      headers: { ...bearer(token), 'content-type': 'text/plain' },
      payload: JSON.stringify({ operation: 'transact', idempotencyKey: 'idem-1', argumentsDigest })
    });
    expect(plain.statusCode).toBe(200);

    const oversized = await app.inject({
      method: 'POST',
      url: '/host/v1/invocations/verify',
      headers: bearer(token),
      payload: {
        operation: 'transact',
        idempotencyKey: 'idem-1',
        argumentsDigest,
        pad: 'x'.repeat(40 * 1024)
      }
    });
    expect(oversized.statusCode).toBe(400);
    expect(oversized.json()).toEqual({ code: 'invalid_request' });
  });
});

describe('preview and code artifact publication', () => {
  it('publishes validated SVG previews pinned to the sealed revision', async () => {
    const { app, store, attachments, signer } = await hostApp();
    const { digest } = await seedDocument(store, 'doc-1', 'source');
    const token = claimsFor(
      signer,
      scope({
        operation: 'render',
        effect: 'read',
        documentId: 'doc-1',
        baseVersion: 1,
        baseDigest: digest
      })
    );
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';
    const ok = await app.inject({
      method: 'POST',
      url: '/host/v1/documents/doc-1/preview',
      headers: bearer(token),
      payload: { version: 1, digest, content: b64(svg) }
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ name: 'preview.svg', mediaType: 'image/svg+xml' });
    expect((ok.json() as { id: string }).id).toMatch(/^document-preview-[0-9a-f]{40}$/);
    expect(attachments.stored.size).toBe(1);

    const wrongPin = await app.inject({
      method: 'POST',
      url: '/host/v1/documents/doc-1/preview',
      headers: bearer(token),
      payload: { version: 1, digest: documentDigest(Buffer.from('other')), content: b64(svg) }
    });
    expect(wrongPin.statusCode).toBe(400);

    const doctype = await app.inject({
      method: 'POST',
      url: '/host/v1/documents/doc-1/preview',
      headers: bearer(token),
      payload: { version: 1, digest, content: b64(`<!DOCTYPE svg>${svg}`) }
    });
    expect(doctype.statusCode).toBe(400);

    // render authority is required even with a valid pin.
    const transactToken = claimsFor(
      signer,
      scope({
        operation: 'transact',
        effect: 'write',
        documentId: 'doc-1',
        baseVersion: 1,
        baseDigest: digest
      })
    );
    const wrongOperation = await app.inject({
      method: 'POST',
      url: '/host/v1/documents/doc-1/preview',
      headers: bearer(transactToken),
      payload: { version: 1, digest, content: b64(svg) }
    });
    expect(wrongOperation.statusCode).toBe(400);
  });

  it('publishes code artifacts only under the derived identity', async () => {
    const { app, signer } = await hostApp();
    const token = claimsFor(signer, scope({ operation: 'code_project_export', effect: 'write' }));
    // Resolve once to recover the derived artifact id.
    const resolved = signer.resolveHostToken(token);
    const verify = await app.inject({
      method: 'POST',
      url: '/host/v1/invocations/verify',
      headers: bearer(token),
      payload: {
        operation: 'code_project_export',
        idempotencyKey: 'idem-1',
        argumentsDigest: resolved.argumentsDigest
      }
    });
    const artifactId = (verify.json() as { artifactId: string }).artifactId;
    expect(artifactId).toMatch(/^code-export-[0-9a-f]{40}$/);

    const zip = buildZip([{ name: 'index.js', data: Buffer.from('console.log(1)', 'utf8') }]);
    const ok = await app.inject({
      method: 'POST',
      url: '/host/v1/artifacts',
      headers: { ...bearer(token), 'idempotency-key': artifactId },
      payload: {
        id: artifactId,
        name: 'snapshot.zip',
        mediaType: 'application/zip',
        content: zip.toString('base64')
      }
    });
    expect(ok.statusCode).toBe(200);

    const forged = await app.inject({
      method: 'POST',
      url: '/host/v1/artifacts',
      headers: { ...bearer(token), 'idempotency-key': 'forged-id' },
      payload: {
        id: 'forged-id',
        name: 'snapshot.zip',
        mediaType: 'application/zip',
        content: zip.toString('base64')
      }
    });
    expect(forged.statusCode).toBe(400);

    const corrupt = await app.inject({
      method: 'POST',
      url: '/host/v1/artifacts',
      headers: { ...bearer(token), 'idempotency-key': artifactId },
      payload: {
        id: artifactId,
        name: 'snapshot.zip',
        mediaType: 'application/zip',
        content: b64('not a zip')
      }
    });
    expect(corrupt.statusCode).toBe(400);

    // A document-editing token has no code export capability.
    const editToken = claimsFor(
      signer,
      scope({ operation: 'transact', effect: 'write', documentId: 'doc-1' })
    );
    const noCapability = await app.inject({
      method: 'POST',
      url: '/host/v1/artifacts',
      headers: { ...bearer(editToken), 'idempotency-key': 'x' },
      payload: {
        id: 'x',
        name: 's.zip',
        mediaType: 'application/zip',
        content: zip.toString('base64')
      }
    });
    expect(noCapability.statusCode).toBe(403);
  });
});

/** Minimal stored-method zip builder for archive validation fixtures. */
function buildZip(entries: { name: string; data: Buffer }[]): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buffer: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, entry.data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 * 0x10000) >>> 0, 38); // regular file, unix mode
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + entry.data.length;
  }
  const centralDirectory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDirectory, eocd]);
}

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('document host wiring (PostgreSQL)', () => {
  it('mounts /host/v1 with bearer authorization and reports the component active', async () => {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = `document_host_${randomBytes(8).toString('hex')}`;
    const connection = new URL(fileConfig.database.connectionString);
    connection.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
    const database = { ...fileConfig.database, connectionString: connection.toString(), schema };
    const setup = createPool(database, () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(setup, schema);
      } finally {
        await setup.end();
      }
    });
    await migrateTestSchema(setup, schema);
    const blobDir = mkdtempSync(join(tmpdir(), 'lkd-doc-host-'));
    cleanup.push(async () => rmSync(blobDir, { recursive: true, force: true }));
    const config = configSchema.parse({
      logging: { level: 'silent' },
      database,
      artifacts: { directory: blobDir },
      document: {
        hostTokenKey: Buffer.from('document-host-wiring-key-32bytes!').toString('base64')
      }
    });
    const built = await buildApp(config);
    cleanup.push(() => built.app.close());

    const unauthorized = await built.app.inject({ url: '/host/v1/documents/doc-1' });
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthorized.json()).toEqual({ code: 'unauthorized' });

    const status = (await built.app.inject({ url: '/api/v1/system' })).json() as {
      components: { id: string; state: string }[];
    };
    expect(status.components.find((c) => c.id === 'document')?.state).toBe('active');
  });

  it('stays unmounted without document.hostTokenKey', async () => {
    const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
    cleanup.push(() => built.app.close());
    const response = await built.app.inject({ url: '/host/v1/documents/doc-1' });
    expect(response.statusCode).toBe(404);
    const status = (await built.app.inject({ url: '/api/v1/system' })).json() as {
      components: { id: string; state: string }[];
    };
    expect(status.components.find((c) => c.id === 'document')?.state).toBe('planned');
  });
});
