import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore, buildExecutionBinding } from '@keeco/agent-runtime';
import { CapabilityPermissions, SqliteCapabilityPermissionStorage } from '@keeco/execution-plane';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';

it('does not turn full_access into undeclared agenda or files permissions, while preserving non-application delegation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agenda-permissions-'));
  const db = await SqliteDatabase.open(join(root, 'store.sqlite'));
  try {
    const owner = await ensureTestLocalOwner(db);
    const store = await SqliteRunStore.open(db);
    const proof = await (
      await openSqliteAuthorityCeilingSource(db)
    ).ceiling({
      subject: { kind: 'local-owner', ownerId: owner.ownerId },
      workspaceId: 'personal'
    });
    if (!proof.ok || !proof.facts.localOwnerAuthentication) throw new Error('owner proof missing');
    const principal = {
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      subject: { kind: 'user' as const, id: owner.userId },
      source: 'trusted-local' as const,
      delegatedBy: null,
      localOwnerAuthentication: proof.facts.localOwnerAuthentication
    };
    const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 };
    const binding = buildExecutionBinding({
      principal,
      agent: null,
      model: null,
      skills: [],
      budget,
      tools: ['agenda.events.read', 'files.read', 'fixture.echo'].map((capability) => ({
        capability,
        capabilityVersion: '1.0.0',
        plugin: null,
        operations: ['read']
      })),
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    });
    const runId = newEntityId();
    await store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      authority: 'isolated',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: '',
      tools: ['agenda.events.read', 'files.read', 'fixture.echo'],
      budget,
      binding,
      principal,
      history: null,
      approvalMode: 'full_access',
      now: new Date()
    });
    await store.advanceDriver(runId, 0, { status: 'running' }, new Date());
    const run = (await store.getRun(runId))!;
    const storage = await SqliteCapabilityPermissionStorage.open(db, store);
    const permissions = new CapabilityPermissions(storage);
    const offer = {
      capability: 'agenda.events.read',
      title: '读取日程',
      executorKey: 'builtin:assistant',
      scope: { kind: 'resources' as const, contextIds: ['personal'] },
      scopeLabel: 'KeeCo',
      canRemember: true
    };
    expect(await permissions.allowsTaskDelegation(run, offer)).toBe(false);
    expect(
      await permissions.allowsTaskDelegation(run, { ...offer, capability: 'files.read' })
    ).toBe(false);
    expect(
      await permissions.allowsTaskDelegation(run, { ...offer, capability: 'fixture.echo' })
    ).toBe(true);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('uses the authenticated local actor before remote account references for permission management', async () => {
  const { default: Fastify } = await import('fastify');
  const { registerCapabilityPermissionRoutes } =
    await import('../apps/api/src/capability-permissions.js');
  const root = await mkdtemp(join(tmpdir(), 'keeco-agenda-permission-actor-'));
  const db = await SqliteDatabase.open(join(root, 'store.sqlite'));
  const app = Fastify();
  try {
    const owner = await ensureTestLocalOwner(db);
    const runs = await SqliteRunStore.open(db);
    const permissions = new CapabilityPermissions(
      await SqliteCapabilityPermissionStorage.open(db, runs)
    );
    app.addHook('preHandler', async (request) => {
      Object.assign(request, {
        localActor: { ownerId: owner.ownerId, userId: owner.userId, tenantId: owner.tenantId },
        accountPrincipal: {
          authentication: {
            kind: 'account-session',
            accountId: newEntityId(),
            sessionId: newEntityId()
          }
        }
      });
    });
    registerCapabilityPermissionRoutes(app, permissions, async () => false);
    const response = await app.inject(
      '/api/v1/account/permission-activity?executorKey=builtin%3Aassistant'
    );
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().executorKey).toBe('builtin:assistant');
  } finally {
    await app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
