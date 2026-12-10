import { expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { openTestLocalOwner } from './helpers/local-owner.js';
import { InMemoryAgentPlatformStore, openSqliteAgentPlatformStore } from '@keeco/agent-platform';
import { creatorAgentOriginContract } from './helpers/creator-agent-origin.js';
import {
  MemoryCreatorStore,
  creatorDigest,
  captureCreatorCreation,
  validateCreatorCreationEvidence,
  CreatorService,
  CreatorRegistry,
  type CreatorJob,
  type CreatorDomain,
  type CreatorCreationEvidence
} from '@keeco/creator-runtime';
import { creatorInputCreationContext } from '@keeco/execution-plane';
import { creatorModelJob } from '@keeco/plugins/authoring';
import type { ExecutionPrincipal } from '@keeco/agent-runtime';
import { openSqliteCreatorStore } from '../apps/api/src/local-creator-store.js';
import {
  creatorEvidenceJob,
  creatorEvidenceContext,
  creatorEvidenceStoreContract
} from './helpers/creator-creation-evidence.js';

it('refuses a Creator origin whose content digest is corrupt instead of persisting an apparent proof', async () => {
  const store = new MemoryCreatorStore();
  const record = creatorEvidenceJob();
  const forged = {
    ...record,
    creation: { schemaVersion: 1, jobId: record.id, contentDigest: 'sha256:' + '0'.repeat(64) }
  };
  await expect(store.create(forged as unknown as CreatorJob)).rejects.toThrow(
    'creator_creation_evidence_invalid'
  );
  expect(await store.get(record, record.id)).toBeNull();
});

it('keeps evidence immutable through memory checkpoints and legacy retries', async () => {
  await creatorEvidenceStoreContract(new MemoryCreatorStore());
});

it('links the actual memory Creator and Agent stores and denies stale write intents', async () => {
  await creatorAgentOriginContract(new MemoryCreatorStore(), new InMemoryAgentPlatformStore());
});

it('retains the SQLite Creator-to-Agent origin across close and reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-creator-agent-origin-'));
  const path = join(dir, 'isolated.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    const { job, agent, root } = await creatorAgentOriginContract(
      (await openSqliteCreatorStore(db)).jobs,
      await openSqliteAgentPlatformStore(db)
    );
    await db.close();
    db = await SqliteDatabase.open(path);
    expect((await (await openSqliteCreatorStore(db)).jobs.get(job, job.id))?.creation).toEqual(
      job.creation
    );
    expect(
      await (await openSqliteAgentPlatformStore(db)).getCreationEvidence(job.tenantId, agent.id)
    ).toEqual(root);
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps evidence with the actual SQLite job across two readers and restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-creator-origin-'));
  const path = join(root, 'isolated.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    const first = (await openSqliteCreatorStore(db)).jobs,
      second = (await openSqliteCreatorStore(db)).jobs;
    const { job, original } = await creatorEvidenceStoreContract(first, second);
    await db.close();
    db = await SqliteDatabase.open(path);
    const reopened = (await openSqliteCreatorStore(db)).jobs;
    expect((await reopened.get(job, job.id))?.creation).toEqual(original);
    await db.query(
      "UPDATE session_creations SET body=json_set(body,'$.creation.contentDigest',?) WHERE id=?",
      ['sha256:' + '0'.repeat(64), job.id]
    );
    await expect(reopened.get(job, job.id)).rejects.toThrow('creator_creation_evidence_invalid');
    await expect(reopened.list(job)).rejects.toThrow('creator_creation_evidence_invalid');
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses unknown fields, wrong scopes, mismatched inputs and revoked admission', async () => {
  const job = creatorEvidenceJob();
  const context = creatorEvidenceContext(job);
  const evidence = await captureCreatorCreation(job, context);
  expect(() =>
    validateCreatorCreationEvidence({ ...evidence, credential: 'secret-sentinel' })
  ).toThrow('creator_creation_evidence_invalid');
  await expect(
    captureCreatorCreation(job, {
      ...context,
      subject: { ...context.subject, scope: { ...context.subject.scope, userId: newEntityId() } }
    })
  ).rejects.toThrow('creator_creation_evidence_invalid');
  await expect(
    captureCreatorCreation(job, {
      ...context,
      source: { kind: 'session-input', inputId: newEntityId(), inputSeq: 1 }
    })
  ).rejects.toThrow('creator_creation_evidence_invalid');
  await expect(
    captureCreatorCreation(job, {
      ...context,
      assertCurrent: async () => {
        throw new Error('revoked-admission');
      }
    })
  ).rejects.toThrow('revoked-admission');
});

it('cannot replace an immutable root by reusing a memory job id with another request alias', async () => {
  const store = new MemoryCreatorStore();
  const job = creatorEvidenceJob();
  job.creation = await captureCreatorCreation(job, creatorEvidenceContext(job));
  await store.create(job);
  await expect(store.create({ ...job, requestKey: 'other-alias' })).rejects.toThrow(
    'creator_id_conflict'
  );
  expect((await store.get(job, job.id))?.creation).toEqual(job.creation);
});

function serviceFixture() {
  const job = creatorEvidenceJob();
  const registry = new CreatorRegistry();
  registry.register({
    pin: {
      plugin: 'isolated-creator',
      version: '1.0.0',
      digest: creatorDigest('code'),
      configDigest: creatorDigest('config')
    },
    commands: [
      {
        name: 'agent-creator',
        capability: 'agent.create',
        title: 'Agent',
        description: '',
        instruction: ''
      }
    ],
    capabilities: [
      {
        id: 'agent.create',
        schema: z.strictObject({}),
        create: (context) =>
          context.save({
            kind: 'agent',
            key: 'root',
            content: {},
            dependencies: [],
            examples: []
          })
      }
    ]
  });
  const store = new MemoryCreatorStore();
  const received: (CreatorCreationEvidence | undefined)[] = [];
  // Only exercises the Creator coordinator's save contract; never invokes its model/test path.
  const domain = {
    save: async (input) => {
      received.push(input.creation);
      return {
        kind: 'agent',
        entityId: newEntityId(),
        name: 'Draft',
        summary: '',
        version: 1,
        digest: creatorDigest('draft')
      };
    }
  } as Pick<CreatorDomain, 'save'> as CreatorDomain;
  let allowed = true;
  const service = new CreatorService({
    store,
    registry,
    domains: { agent: domain, skill: domain },
    authorize: async () => {
      if (!allowed) throw new Error('current-permission-revoked');
    }
  });
  return {
    job,
    store,
    service,
    received,
    revoke: () => {
      allowed = false;
    }
  };
}

it('creates the proof atomically with its job and forwards the durable proof to domain save', async () => {
  const f = serviceFixture();
  const context = creatorEvidenceContext(f.job);
  const injected = { ...f.job, proof: 'secret-sentinel', creation: { forged: true } };
  const created = await f.service.create(
    injected,
    'agent-creator',
    {},
    'service-create',
    undefined,
    undefined,
    context
  );
  expect(created.creation?.creator).toEqual(context.subject.creator);
  expect(f.received).toEqual([created.creation]);
  const saved = (await f.store.get(f.job, created.id))!;
  expect(saved.creation).toEqual(created.creation);
  expect(JSON.stringify(saved)).not.toContain('secret-sentinel');
  expect(JSON.stringify(saved)).not.toContain('assertCurrent');
  expect(creatorModelJob(saved, true)).not.toHaveProperty('creation');
  f.revoke();
  await expect(f.service.get(f.job, created.id)).rejects.toThrow('current-permission-revoked');
  expect((await f.store.get(f.job, created.id))?.creation).toEqual(created.creation);
});

it('captures the accepted human input, keeps it through native filling, and never backfills legacy intake', async () => {
  const f = serviceFixture();
  const principal: ExecutionPrincipal = {
    tenantId: f.job.tenantId,
    workspaceId: 'personal',
    subject: { kind: 'user', id: f.job.userId },
    source: 'http-session',
    delegatedBy: null,
    accountAuthentication: {
      kind: 'account-session',
      accountId: newEntityId(),
      sessionId: newEntityId()
    }
  };
  const source = { inputId: newEntityId(), inputSeq: 1, text: '/agent-creator accepted request' };
  const active = vi.fn(async () => true);
  const context = creatorInputCreationContext(principal, source, active);
  const intake = (await f.service.acceptCommand(f.job, source, undefined, context))!;
  expect(intake.creation).toMatchObject({
    source: { kind: 'session-input', inputId: source.inputId, inputSeq: 1 },
    creator: { kind: 'account', id: principal.accountAuthentication!.accountId }
  });
  if (principal.accountAuthentication?.kind !== 'account-session')
    throw new Error('Missing test identity');
  expect(JSON.stringify(intake.creation)).not.toContain(principal.accountAuthentication.sessionId);
  expect(active).toHaveBeenCalled();
  await expect(
    f.service.create(f.job, 'agent-creator', {}, 'fill', undefined, source.inputSeq, {
      ...context,
      subject: { ...context.subject, creator: { kind: 'account', id: newEntityId() } }
    })
  ).rejects.toThrow('creator_creation_identity_invalid');
  const filled = await f.service.create(
    f.job,
    'agent-creator',
    {},
    'fill',
    undefined,
    source.inputSeq
  );
  expect(filled.id).toBe(intake.id);
  expect(filled.creation).toEqual(intake.creation);
  expect(f.received).toEqual([intake.creation]);
  const oldSource = { inputId: newEntityId(), inputSeq: 2, text: '/agent-creator old task' };
  const legacy = await f.service.acceptCommand(f.job, oldSource);
  const replay = await f.service.acceptCommand(
    f.job,
    oldSource,
    undefined,
    creatorInputCreationContext(principal, oldSource, active)
  );
  expect(replay?.id).toBe(legacy?.id);
  expect(replay?.creation).toBeUndefined();
  const deniedSource = { inputId: newEntityId(), inputSeq: 3, text: '/agent-creator denied' };
  await expect(
    f.service.acceptCommand(
      f.job,
      deniedSource,
      undefined,
      creatorInputCreationContext(principal, deniedSource, async () => false)
    )
  ).rejects.toThrow('creator_creation_identity_invalid');
  expect(await f.store.list(f.job)).toHaveLength(2);
});

it('captures the actual SQLite owner without an account and rechecks its active state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-creator-owner-'));
  const db = await SqliteDatabase.open(join(dir, 'isolated.sqlite'));
  try {
    const owners = await openTestLocalOwner(db);
    const owner = await owners.ensure();
    const ceiling = await (
      await openSqliteAuthorityCeilingSource(db)
    ).ceiling({
      subject: { kind: 'local-owner', ownerId: owner.ownerId },
      workspaceId: 'personal'
    });
    if (!ceiling.ok || !ceiling.facts.localOwnerAuthentication) throw new Error('Missing owner');
    const principal: ExecutionPrincipal = {
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      subject: { kind: 'user', id: owner.userId },
      source: 'trusted-local',
      delegatedBy: null,
      localOwnerAuthentication: ceiling.facts.localOwnerAuthentication
    };
    const job = { ...creatorEvidenceJob(), tenantId: owner.tenantId, userId: owner.userId };
    const input = { inputId: newEntityId(), inputSeq: 1 };
    job.origin = { ...input, requirement: 'create an agent' };
    job.requestDigest = creatorDigest({ command: job.command, ...job.origin });
    const context = creatorInputCreationContext(principal, input, async (proof) => {
      const current = await owners.current();
      return (
        !!current &&
        current.ownerId === proof.localOwnerAuthentication?.ownerId &&
        current.deviceId === proof.localOwnerAuthentication.deviceId &&
        current.tenantId === proof.tenantId &&
        current.userId === proof.subject.id
      );
    });
    const evidence = await captureCreatorCreation(job, context);
    expect(evidence).toMatchObject({
      creator: { kind: 'local-owner', id: owner.ownerId },
      deviceId: owner.deviceId
    });
    expect((await db.query('SELECT count(*) AS count FROM identity_accounts')).rows[0]?.count).toBe(
      0
    );
    // The source captures the admitted values; mutation by a later caller cannot replace them.
    Object.assign(principal.localOwnerAuthentication!, { ownerId: newEntityId() });
    input.inputId = newEntityId();
    await expect(context.assertCurrent()).resolves.toBeUndefined();
    expect(context.source).toMatchObject({ inputId: job.origin.inputId });
    await db.query("UPDATE identity_users SET status='disabled' WHERE id=?", [owner.userId]);
    await expect(context.assertCurrent()).rejects.toThrow('local_owner_inactive');
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
