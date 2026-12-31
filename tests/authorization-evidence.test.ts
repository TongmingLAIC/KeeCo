import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import type { AuthorizationRequest, Decision } from '@keeco/contracts';
import {
  AuthorizationPortService,
  openSqliteAuthorizationAuditStore,
  authorizationSnapshotDigest,
  validateAuthorizationEvidence,
  verifyAuthorizationBasisSnapshot,
  type AuthorizationAuditEntry
} from '@keeco/identity';
import { evidenceFixture } from './helpers/authorization-evidence.js';

const contexts: Context[] = [];
const dirs: string[] = [];
const databases: SqliteDatabase[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose();
  for (const db of databases.splice(0)) await db.close();
  for (const root of dirs.splice(0)) await rm(root, { recursive: true, force: true });
});
function port(sink?: (entry: AuthorizationAuditEntry) => Promise<void>, auditTimeoutMs = 10) {
  const ctx = new Context();
  contexts.push(ctx);
  return new AuthorizationPortService(ctx, {
    hostAuthority: 'account',
    auditTimeoutMs,
    ...(sink ? { auditSink: sink } : {})
  });
}
async function storage() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-evidence-'));
  dirs.push(root);
  const path = join(root, 'audit.sqlite');
  const db = await SqliteDatabase.open(path);
  databases.push(db);
  return { path, db, store: await openSqliteAuthorizationAuditStore(db) };
}

it('validates references strictly and rejects a mismatching domain snapshot', () => {
  const f = evidenceFixture();
  expect(validateAuthorizationEvidence(f.evidenceFor())).toEqual(f.evidenceFor());
  expect(() =>
    validateAuthorizationEvidence({ ...f.evidenceFor(), token: 'secret-sentinel' })
  ).toThrow();
  expect(() =>
    validateAuthorizationEvidence({
      ...f.evidenceFor(),
      basis: [{ ...f.basis, credentials: 'secret-sentinel' }]
    })
  ).toThrow();
  expect(() => validateAuthorizationEvidence({ ...f.evidenceFor(), schemaVersion: 2 })).toThrow();
  expect(() =>
    validateAuthorizationEvidence({
      ...f.evidenceFor(),
      basis: [
        f.basis,
        { ...f.basis, contentDigest: authorizationSnapshotDigest({ changed: true }) }
      ]
    })
  ).toThrow();
  expect(() => verifyAuthorizationBasisSnapshot(f.basis, f.snapshot)).not.toThrow();
  expect(() => verifyAuthorizationBasisSnapshot(f.basis, { ...f.snapshot, revision: '2' })).toThrow(
    /digest_mismatch/
  );
  expect(authorizationSnapshotDigest({ b: 2, a: 1 })).toBe(
    authorizationSnapshotDigest({ a: 1, b: 2 })
  );
});

it.each(['subject', 'action', 'resource', 'arguments', 'policy', 'unknown'] as const)(
  'refuses evidence replay or tampering: %s',
  async (change) => {
    const f = evidenceFixture();
    const service = port(async () => {});
    const decision = f.allow();
    if (change === 'policy' && decision.effect === 'allow')
      decision.policyVersion = 'unconfirmed/2';
    if (change === 'unknown') Object.assign(decision.evidence!, { credentials: 'secret-sentinel' });
    service.evaluator(f.request.resource.type, {
      authority: 'account',
      evidenceRequired: true,
      evaluate: async () => decision
    });
    let request = f.request;
    if (change === 'subject')
      request = {
        ...request,
        principal: {
          ...request.principal,
          accountId: newEntityId()
        } as AuthorizationRequest['principal']
      };
    if (change === 'action') request = { ...request, action: 'agent.service.enable' };
    if (change === 'resource')
      request = { ...request, resource: { ...request.resource, id: newEntityId() } };
    if (change === 'arguments')
      request = {
        ...request,
        context: { argumentsDigest: authorizationSnapshotDigest({ audience: 'everyone' }) }
      };
    expect((await service.authorize(request)).effect).not.toBe('allow');
    expect(JSON.stringify(service.auditLog())).not.toContain('secret-sentinel');
  }
);

it('requires durable evidence and refuses writer failure or timeout before a mutation', async () => {
  const f = evidenceFixture();
  const mutation = vi.fn();
  for (const sink of [
    undefined,
    async () => {
      throw new Error('offline');
    },
    async () => new Promise<void>(() => {})
  ]) {
    const service = port(sink);
    service.evaluator(f.request.resource.type, {
      authority: 'account',
      evidenceRequired: true,
      evaluate: async (request) => f.allow(request)
    });
    const decision = await service.authorize(f.request);
    if (decision.effect === 'allow') mutation();
    expect(decision.effect).toBe('unavailable');
  }
  expect(mutation).not.toHaveBeenCalled();
});

it('rejects a changed basis after the audit await even when policy and obligations are unchanged', async () => {
  const f = evidenceFixture();
  let revision = '1';
  const service = port(async () => {
    revision = '2';
  });
  service.evaluator(f.request.resource.type, {
    authority: 'account',
    evidenceRequired: true,
    evaluate: async (request) => {
      const decision = f.allow(request);
      decision.evidence!.basis[0] = { ...f.basis, revision };
      return decision;
    }
  });
  expect((await service.authorize(f.request)).effect).not.toBe('allow');
  expect(service.auditLog().at(-1)?.supersedesDecisionId).toBe(service.auditLog()[0]?.decisionId);
});

it('detaches the request and decision evidence from mutable caller and evaluator objects', async () => {
  const f = evidenceFixture();
  const original = f.evidenceFor();
  const service = port(async () => {
    // This mutates the producer's object after the decision has crossed the port.
    original.basis[0]!.revision = 'tampered';
    Object.assign(f.request.resource, { id: newEntityId() });
  });
  let count = 0;
  service.evaluator(f.request.resource.type, {
    authority: 'account',
    evidenceRequired: true,
    evaluate: async (input) => {
      count += 1;
      return {
        ...f.allow(input),
        evidence:
          count === 1
            ? original
            : { ...f.evidenceFor(input), basis: [{ ...f.basis, revision: '1' }] }
      };
    }
  });
  const result = await service.authorize(f.request);
  expect(result.effect).toBe('allow');
  expect(result.evidence?.basis[0]?.revision).toBe('1');
  const diagnostic = service.auditLog();
  diagnostic[0]!.evidence!.basis[0]!.revision = 'diagnostic-only';
  expect(service.auditLog()[0]?.evidence?.basis[0]?.revision).toBe('1');
});

it('retains both delegation and resource evidence, bound to the fixed run initiator', async () => {
  const f = evidenceFixture();
  const service = port(async () => {});
  const delegationId = newEntityId();
  const request: AuthorizationRequest = {
    ...f.request,
    principal: {
      kind: 'agent-run',
      runId: newEntityId(),
      delegationId,
      initiator: f.request.principal as Exclude<
        AuthorizationRequest['principal'],
        { kind: 'agent-run' }
      >,
      scope: f.scope
    }
  };
  service.evaluator('delegation', {
    authority: 'account',
    evidenceRequired: true,
    evaluate: async (input) => {
      const decision = f.allow(input);
      decision.evidence!.basis = [{ ...f.basis, domain: 'identity', id: delegationId }];
      return decision;
    }
  });
  service.evaluator(f.request.resource.type, {
    authority: 'account',
    evidenceRequired: true,
    evaluate: async (input) => f.allow(input)
  });
  const decision = await service.authorize(request);
  expect(decision.effect).toBe('allow');
  expect(decision.evidence?.basis.map((ref) => ref.domain).sort()).toEqual(['agent', 'identity']);
  expect(service.auditLog()[0]).toMatchObject({ delegationId, initiatorId: f.scope.userId });
});

it('reopens allowed and refused evidence, isolates both owner keys, and preserves legacy incompleteness', async () => {
  const f = evidenceFixture();
  const { path, db, store } = await storage();
  // Durable rows are the subject here; a loaded runner's SQLite write must not read as an audit outage.
  const service = port((entry) => store.append(entry), 5_000);
  let refused = false;
  service.evaluator(f.request.resource.type, {
    authority: 'account',
    evidenceRequired: true,
    evaluate: async (input): Promise<Decision> =>
      refused
        ? {
            effect: 'deny',
            decisionId: newEntityId(),
            reason: 'license_revoked',
            evidence: f.evidenceFor(input)
          }
        : f.allow(input)
  });
  const allowed = await service.authorize({
    ...f.request,
    token: 'secret-sentinel'
  } as AuthorizationRequest);
  expect(allowed.effect).toBe('allow');
  refused = true;
  const denied = await service.authorize(f.request);
  expect(denied.effect).toBe('deny');
  const historical = {
    ...service.auditLog()[0]!,
    decisionId: newEntityId(),
    evidence: null,
    evidenceStatus: 'legacy-incomplete' as const
  };
  await store.append(historical);
  // Simulate an actual pre-evidence payload without upgrading it during read.
  const raw = (
    await db.query('SELECT payload FROM authorization_decisions WHERE id=?', [
      historical.decisionId
    ])
  ).rows[0]!;
  const payload = JSON.parse(String(raw.payload));
  delete payload.evidence;
  delete payload.evidenceStatus;
  await db.query('UPDATE authorization_decisions SET payload=? WHERE id=?', [
    JSON.stringify(payload),
    historical.decisionId
  ]);
  await db.close();
  databases.splice(databases.indexOf(db), 1);
  const reopened = await SqliteDatabase.open(path);
  databases.push(reopened);
  const reader = await openSqliteAuthorizationAuditStore(reopened);
  for (const decision of [allowed, denied]) {
    expect(await reader.readDecision(f.scope, decision.decisionId)).toMatchObject({
      effect: decision.effect,
      evidence: f.evidenceFor(),
      policyVersion: 'publication/1',
      evidenceStatus: 'recorded'
    });
    expect(
      await reader.readDecision({ ...f.scope, userId: newEntityId() }, decision.decisionId)
    ).toBeNull();
    expect(
      await reader.readDecision({ ...f.scope, tenantId: newEntityId() }, decision.decisionId)
    ).toBeNull();
  }
  expect(await reader.readDecision(f.scope, historical.decisionId)).toMatchObject({
    evidence: null,
    evidenceStatus: 'legacy-incomplete'
  });
  expect(
    JSON.stringify((await reopened.query('SELECT * FROM authorization_decisions')).rows)
  ).not.toContain('secret-sentinel');
  await expect(reader.append(historical)).rejects.toThrow();
});

it('allows the owning SQLite transaction to roll back mutation and audit together', async () => {
  const f = evidenceFixture();
  const { db, store } = await storage();
  const service = port(async () => {});
  service.evaluator(f.request.resource.type, {
    authority: 'account',
    evidenceRequired: true,
    evaluate: async (input) => f.allow(input)
  });
  await service.authorize(f.request);
  const entry = service.auditLog()[0]!;
  await db.query('CREATE TABLE domain_change (id TEXT PRIMARY KEY)');
  await expect(
    db.transaction([
      { sql: 'INSERT INTO domain_change VALUES (?)', params: [newEntityId()] },
      store.appendStatement(entry),
      store.appendStatement(entry)
    ])
  ).rejects.toThrow();
  expect((await db.query('SELECT * FROM domain_change')).rows).toEqual([]);
  expect(await store.readDecision(f.scope, entry.decisionId)).toBeNull();
  await db.transaction([
    { sql: 'INSERT INTO domain_change VALUES (?)', params: [newEntityId()] },
    store.appendStatement(entry)
  ]);
  expect(await store.readDecision(f.scope, entry.decisionId)).toMatchObject({
    evidenceStatus: 'recorded'
  });
});
