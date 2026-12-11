import { createHmac } from 'node:crypto';
import { isEntityId } from '@keeco/ids';
import { describe, expect, it } from 'vitest';
import {
  DocumentError,
  MAX_CONTROL_BYTES,
  HostTokenSigner,
  InMemoryDocumentStore,
  decodeGrants,
  documentDigest,
  invocationArgumentsDigest,
  invocationScope,
  officeDocumentId,
  zeroGrant,
  type DocumentActor,
  type DocumentGrant,
  type HostClaims,
  type HostInvocationRequest
} from '@keeco/document';

/**
 * P14 batch 2 contract: host token signer (legacy hosttoken/signer.go,
 * document.go, grants.go) — issue/resolve round trips, strict wire parsing,
 * time windows, grant decoding, invocation scope derivation and document
 * pinning against the store.
 */

const KEY = 'host-token-test-key-≥16-bytes';
const actor: DocumentActor = { tenantId: 'tenant-1', userId: 'user-1' };

function baseClaims(): HostClaims {
  return {
    actor,
    installationId: 'inst-1',
    turnId: 'turn-1',
    callId: 'call-1',
    grants: [],
    invocation: {
      operation: 'transact',
      effect: 'write',
      documentId: 'office-doc-1',
      baseVersion: 0,
      baseDigest: '',
      readVersion: 0,
      readDigest: '',
      proposalId: '',
      attachmentIds: [],
      publishAttachmentId: '',
      allowDocumentCreation: false
    },
    idempotencyKey: 'idem-1',
    argumentsDigest: documentDigest(Buffer.from('{}', 'utf8'))
  };
}

function baseRequest(overrides: Partial<HostInvocationRequest> = {}): HostInvocationRequest {
  return {
    actor,
    installationId: 'inst-1',
    turnId: 'turn-1',
    callId: 'call-1',
    operation: 'transact',
    effect: 'write',
    idempotencyKey: 'idem-1',
    arguments: '{}',
    grants: [],
    ...overrides
  };
}

/** Sign an arbitrary payload with the legacy context, for hostile fixtures. */
function signRaw(payload: string, key = KEY): string {
  const encoded = Buffer.from(payload, 'utf8').toString('base64url');
  const signature = createHmac('sha256', Buffer.from(key, 'utf8'))
    .update(`tlaic.host-callback.v1\x00${encoded}`, 'utf8')
    .digest('base64url');
  return `${encoded}.${signature}`;
}

describe('HostTokenSigner construction', () => {
  it('rejects short keys and out-of-range TTLs', () => {
    expect(() => new HostTokenSigner('short', 1000)).toThrow(DocumentError);
    expect(() => new HostTokenSigner(KEY, 0)).toThrow(DocumentError);
    expect(() => new HostTokenSigner(KEY, 120_001)).toThrow(DocumentError);
    expect(() => new HostTokenSigner(KEY, 120_000)).not.toThrow();
  });
});

describe('HostTokenSigner issue/resolve', () => {
  it('round-trips claims with grants and invocation', () => {
    const signer = new HostTokenSigner(KEY, 60_000);
    const grant: DocumentGrant = {
      ...zeroGrant(),
      documentId: 'doc-9',
      version: 3,
      digest: documentDigest(Buffer.from('v3', 'utf8')),
      format: 'markdown',
      startCharacter: 0,
      endCharacter: 12
    };
    const claims = { ...baseClaims(), grants: [grant] };
    const resolved = signer.resolveHostToken(signer.issue(claims));
    expect(resolved).toEqual(claims);
  });

  it('rejects tampered payloads and signatures', () => {
    const signer = new HostTokenSigner(KEY, 60_000);
    const token = signer.issue(baseClaims());
    const [encoded, signature] = token.split('.');
    expect(() => signer.resolveHostToken(`${encoded}x.${signature}`)).toThrow(DocumentError);
    expect(() => signer.resolveHostToken(`${encoded}.${signature!.slice(1)}a`)).toThrow(
      DocumentError
    );
    expect(() => signer.resolveHostToken(token)).not.toThrow();
    expect(() => signer.resolveHostToken(`${token}.extra`)).toThrow(DocumentError);
    expect(() => signer.resolveHostToken('no-dot')).toThrow(DocumentError);
  });

  it('rejects expired, future-issued and over-long windows', () => {
    let now = 1_800_000_000_000;
    const signer = new HostTokenSigner(KEY, 60_000, { now: () => now });
    const token = signer.issue(baseClaims());
    expect(() => signer.resolveHostToken(token)).not.toThrow();
    now += 61_000; // exp <= now
    expect(() => signer.resolveHostToken(token)).toThrow(DocumentError);
    now = 1_800_000_000_000 - 1000; // iat > now
    expect(() => signer.resolveHostToken(token)).toThrow(DocumentError);
    // exp - iat > 120s cannot be issued by the signer; sign a hostile payload.
    const hostile = signRaw(
      JSON.stringify({
        actor: { tenantId: actor.tenantId, actorId: actor.userId },
        installationId: 'inst-1',
        turnId: 'turn-1',
        callId: 'call-1',
        invocation: { operation: 'transact', effect: 'write', documentId: 'office-doc-1' },
        iat: 1_800_000_000,
        exp: 1_800_000_121,
        idempotencyKey: 'idem-1',
        argumentsDigest: documentDigest(Buffer.from('{}', 'utf8'))
      })
    );
    const atIssueTime = new HostTokenSigner(KEY, 60_000, { now: () => 1_800_000_000_500 });
    expect(() => atIssueTime.resolveHostToken(hostile)).toThrow(DocumentError);
  });

  it('rejects unknown fields and wrong wire types', () => {
    const signer = new HostTokenSigner(KEY, 60_000, { now: () => 1_800_000_000_000 });
    const good = {
      actor: { tenantId: actor.tenantId, actorId: actor.userId },
      installationId: 'inst-1',
      turnId: 'turn-1',
      callId: 'call-1',
      invocation: { operation: 'transact', effect: 'write', documentId: 'office-doc-1' },
      iat: 1_800_000_000,
      exp: 1_800_000_060,
      idempotencyKey: 'idem-1',
      argumentsDigest: documentDigest(Buffer.from('{}', 'utf8'))
    };
    expect(() => signer.resolveHostToken(signRaw(JSON.stringify(good)))).not.toThrow();
    expect(() =>
      signer.resolveHostToken(signRaw(JSON.stringify({ ...good, extra: true })))
    ).toThrow(DocumentError);
    expect(() =>
      signer.resolveHostToken(
        signRaw(JSON.stringify({ ...good, actor: { tenantId: 't', actorId: 'u', x: 1 } }))
      )
    ).toThrow(DocumentError);
    expect(() => signer.resolveHostToken(signRaw(JSON.stringify({ ...good, iat: 'now' })))).toThrow(
      DocumentError
    );
    expect(() =>
      signer.resolveHostToken(
        signRaw(JSON.stringify({ ...good, invocation: { operation: 'transact', bogus: 1 } }))
      )
    ).toThrow(DocumentError);
  });
});

describe('decodeGrants', () => {
  it('round-trips PDF character ranges and rejects mixed text/page-note grants', () => {
    const wire = {
      documentId: 'pdf',
      version: 1,
      digest: 'a'.repeat(64),
      format: 'pdf',
      page: 2,
      startCharacter: 0,
      endCharacter: 4
    };
    expect(decodeGrants([JSON.stringify(wire)])[0]).toMatchObject(wire);
    for (const invalid of [
      { ...wire, page: 0 },
      { ...wire, annotationId: '1R' },
      { ...wire, startCharacter: 5 }
    ])
      expect(() => decodeGrants([JSON.stringify(invalid)])).toThrow(DocumentError);
  });
  const grantJson = JSON.stringify({
    documentId: 'doc-1',
    version: 2,
    digest: documentDigest(Buffer.from('v2', 'utf8')),
    format: 'docx'
  });

  it('decodes valid grants and rejects duplicates, unknown fields and bad shapes', () => {
    expect(decodeGrants([grantJson])).toHaveLength(1);
    expect(() => decodeGrants([grantJson, grantJson])).toThrow(DocumentError);
    expect(() => decodeGrants([JSON.stringify({ ...JSON.parse(grantJson), unknown: 1 })])).toThrow(
      DocumentError
    );
    expect(() =>
      decodeGrants([JSON.stringify({ ...JSON.parse(grantJson), version: 1.5 })])
    ).toThrow(DocumentError);
    expect(() =>
      decodeGrants([JSON.stringify({ ...JSON.parse(grantJson), format: 'bogus' })])
    ).toThrow(
      DocumentError // unknown format fails Grant.Valid
    );
    expect(() => decodeGrants(['not json'])).toThrow(DocumentError);
    expect(() =>
      decodeGrants(
        Array.from({ length: 17 }, (_, index) =>
          JSON.stringify({ ...JSON.parse(grantJson), documentId: `doc-${index}` })
        )
      )
    ).toThrow(DocumentError);
  });
});

describe('invocationScope derivation', () => {
  it('rejects invalid envelopes and arguments', () => {
    expect(() => invocationScope(baseRequest({ callId: '' }))).toThrow(DocumentError);
    expect(() => invocationScope(baseRequest({ arguments: '' }))).toThrow(DocumentError);
    expect(() => invocationScope(baseRequest({ arguments: '[1]' }))).toThrow(DocumentError);
    expect(() => invocationScope(baseRequest({ arguments: 'not json' }))).toThrow(DocumentError);
    expect(() =>
      invocationScope(baseRequest({ arguments: JSON.stringify({ attachmentId: 'bad\nid' }) }))
    ).toThrow(DocumentError);
  });

  it('derives document identity from a lone attachmentId', () => {
    const scope = invocationScope(
      baseRequest({ operation: 'open', arguments: JSON.stringify({ attachmentId: 'att-1' }) })
    );
    expect(scope.documentId).toBe(officeDocumentId(actor, 'attachment:att-1'));
    expect(scope.allowDocumentCreation).toBe(true); // open + write
    expect(scope.attachmentIds).toEqual(['att-1']);
    const readOnly = invocationScope(
      baseRequest({
        operation: 'open',
        effect: 'read',
        arguments: JSON.stringify({ attachmentId: 'att-1' })
      })
    );
    expect(readOnly.allowDocumentCreation).toBe(false);
  });

  it('derives document identity for create/write and seals export publications', () => {
    const created = invocationScope(baseRequest({ operation: 'create', arguments: '{}' }));
    expect(created.documentId).toBe(officeDocumentId(actor, 'idem-1'));
    expect(created.allowDocumentCreation).toBe(true);

    const digest = documentDigest(Buffer.from('base', 'utf8'));
    const exported = invocationScope(
      baseRequest({
        operation: 'export',
        arguments: JSON.stringify({ documentId: 'doc-7', baseDigest: digest, baseVersion: 4 })
      })
    );
    expect(exported.publishAttachmentId).toMatch(/^office-export-[0-9a-f]{40}$/);
  });

  it('collects command assetIds, sorted and deduplicated, within the control message byte budget', () => {
    const scope = invocationScope(
      baseRequest({
        arguments: JSON.stringify({
          documentId: 'doc-1',
          commands: [{ assetId: 'b' }, { op: 'noop' }, { assetId: 'a' }, { assetId: 'b' }]
        })
      })
    );
    expect(scope.attachmentIds).toEqual(['a', 'b']);
    const commands = [...Array.from({ length: 100 }, () => ({})), { assetId: 'last' }];
    const request = (extra: string) =>
      baseRequest({ arguments: JSON.stringify({ documentId: 'doc-1', commands, extra }) });
    expect(invocationScope(request('')).attachmentIds).toEqual(['last']);
    expect(() => invocationScope(request('x'.repeat(MAX_CONTROL_BYTES)))).toThrow(DocumentError);
  });
});

describe('issueInvocation with a document store', () => {
  it('allocates a durable UUIDv7 for creation and preserves it after signer remount', async () => {
    const store = new InMemoryDocumentStore();
    const request = baseRequest({ operation: 'create', arguments: '{}' });
    const firstSigner = new HostTokenSigner(KEY, 60_000, { store });
    const first = firstSigner.resolveHostToken(await firstSigner.issueInvocation(request));
    expect(isEntityId(first.invocation.documentId)).toBe(true);
    const remounted = new HostTokenSigner(KEY, 60_000, { store });
    expect(
      remounted.resolveHostToken(await remounted.issueInvocation(request)).invocation.documentId
    ).toBe(first.invocation.documentId);
    await expect(new HostTokenSigner(KEY, 60_000).issueInvocation(request)).rejects.toThrow(
      /requires the document authority/
    );
  });
  it('uses the trusted attachment mapping for canonical and historical import entries', async () => {
    const store = new InMemoryDocumentStore();
    const signer = new HostTokenSigner(KEY, 60_000, {
      store,
      resolveAttachmentIdentity: async () => ({
        importKey: 'old-upload-alias',
        artifactId: 'canonical-artifact'
      })
    });
    const open = async (attachmentId: string) =>
      signer.resolveHostToken(
        await signer.issueInvocation(
          baseRequest({ operation: 'open', arguments: JSON.stringify({ attachmentId }) })
        )
      ).invocation.documentId;
    expect(await open('old-upload-alias')).toBe(await open('canonical-artifact'));
  });
  async function storeWithDocument(content = 'hello') {
    const store = new InMemoryDocumentStore();
    const documentId = officeDocumentId(actor, 'idem-1');
    const body = Buffer.from(content, 'utf8');
    await store.commitBatch(actor, documentId, {
      expectedVersion: 0,
      revision: {
        id: documentId,
        version: 1,
        content: body,
        digest: documentDigest(body),
        format: 'markdown',
        sourceName: ''
      },
      proposals: [],
      receipt: { key: 'seed', digest: documentDigest(body), response: { ok: true } }
    });
    return { store, documentId, digest: documentDigest(body) };
  }

  it('pins the current revision baseline into the scope', async () => {
    const { store, documentId, digest } = await storeWithDocument();
    const signer = new HostTokenSigner(KEY, 60_000, { store });
    const token = await signer.issueInvocation(
      baseRequest({ arguments: JSON.stringify({ documentId }) })
    );
    const claims = signer.resolveHostToken(token);
    expect(claims.invocation.baseVersion).toBe(1);
    expect(claims.invocation.baseDigest).toBe(digest);
    expect(claims.argumentsDigest).toBe(invocationArgumentsDigest(JSON.stringify({ documentId })));
  });

  it('fails closed on digest mismatch and missing baselines', async () => {
    const { store, documentId } = await storeWithDocument();
    const signer = new HostTokenSigner(KEY, 60_000, { store });
    const wrongDigest = documentDigest(Buffer.from('other', 'utf8'));
    await expect(
      signer.issueInvocation(
        baseRequest({
          arguments: JSON.stringify({ documentId, baseVersion: 1, baseDigest: wrongDigest })
        })
      )
    ).rejects.toMatchObject({ code: 'document_version_conflict' });
    await expect(
      signer.issueInvocation(baseRequest({ arguments: JSON.stringify({ documentId: 'ghost' }) }))
    ).rejects.toMatchObject({ code: 'document_not_found' });
  });

  it('verifies grant review baselines byte-for-byte', async () => {
    const { store, documentId, digest } = await storeWithDocument();
    const signer = new HostTokenSigner(KEY, 60_000, { store });
    const goodGrant = JSON.stringify({
      documentId,
      version: 1,
      digest,
      format: 'markdown',
      endCharacter: 5
    });
    const token = await signer.issueInvocation(
      baseRequest({ arguments: JSON.stringify({ documentId }), grants: [goodGrant] })
    );
    expect(signer.resolveHostToken(token).grants).toHaveLength(1);
    const stale = JSON.stringify({
      documentId,
      version: 1,
      digest: documentDigest(Buffer.from('stale', 'utf8')),
      format: 'markdown',
      endCharacter: 5
    });
    await expect(
      signer.issueInvocation(
        baseRequest({ arguments: JSON.stringify({ documentId }), grants: [stale] })
      )
    ).rejects.toMatchObject({ code: 'document_not_found' });
  });

  it('pins undo read versions and confirm/reject proposals', async () => {
    const { store, documentId, digest } = await storeWithDocument();
    const v2 = Buffer.from('hello v2', 'utf8');
    await store.commitBatch(actor, documentId, {
      expectedVersion: 1,
      revision: {
        id: documentId,
        version: 2,
        content: v2,
        digest: documentDigest(v2),
        format: 'markdown',
        sourceName: ''
      },
      proposals: [],
      receipt: { key: 'seed-2', digest: documentDigest(v2), response: { ok: true } }
    });
    await store.commitBatch(actor, documentId, {
      expectedVersion: 2,
      revision: null,
      proposals: [
        {
          id: 'prop-1',
          baseVersion: 2,
          digest: documentDigest(v2),
          content: v2,
          metadata: {},
          status: 'pending'
        }
      ],
      receipt: { key: 'seed-3', digest: documentDigest(v2), response: { ok: true } }
    });
    const signer = new HostTokenSigner(KEY, 60_000, { store });

    const undo = await signer.issueInvocation(
      baseRequest({ operation: 'undo', arguments: JSON.stringify({ documentId }) })
    );
    const undoClaims = signer.resolveHostToken(undo);
    expect(undoClaims.invocation.readVersion).toBe(1);
    expect(undoClaims.invocation.readDigest).toBe(digest);

    const confirm = await signer.issueInvocation(
      baseRequest({
        operation: 'confirm',
        arguments: JSON.stringify({ documentId, proposalId: 'prop-1' })
      })
    );
    const confirmClaims = signer.resolveHostToken(confirm);
    expect(confirmClaims.invocation.proposalId).toBe('prop-1');
    expect(confirmClaims.invocation.readVersion).toBe(2);

    await expect(
      signer.issueInvocation(
        baseRequest({ operation: 'confirm', arguments: JSON.stringify({ documentId }) })
      )
    ).rejects.toThrow(DocumentError);
  });

  it('rejects redo without an explicit targetVersion and pins readVersion when provided', async () => {
    const { store, documentId, digest } = await storeWithDocument();
    const v2 = Buffer.from('hello v2', 'utf8');
    await store.commitBatch(actor, documentId, {
      expectedVersion: 1,
      revision: {
        id: documentId,
        version: 2,
        content: v2,
        digest: documentDigest(v2),
        format: 'markdown',
        sourceName: ''
      },
      proposals: [],
      receipt: { key: 'seed-redo-2', digest: documentDigest(v2), response: { ok: true } }
    });
    const signer = new HostTokenSigner(KEY, 60_000, { store });

    await expect(
      signer.issueInvocation(
        baseRequest({ operation: 'redo', arguments: JSON.stringify({ documentId }) })
      )
    ).rejects.toMatchObject({ code: 'document_invalid' });

    await expect(
      signer.issueInvocation(
        baseRequest({
          operation: 'redo',
          arguments: JSON.stringify({ documentId, targetVersion: null })
        })
      )
    ).rejects.toMatchObject({ code: 'document_invalid' });

    const redo = await signer.issueInvocation(
      baseRequest({
        operation: 'redo',
        arguments: JSON.stringify({ documentId, targetVersion: 1 })
      })
    );
    const redoClaims = signer.resolveHostToken(redo);
    expect(redoClaims.invocation.readVersion).toBe(1);
    expect(redoClaims.invocation.readDigest).toBe(digest);
  });
});
