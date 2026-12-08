import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore, buildExecutionBinding } from '@keeco/agent-runtime';
import {
  SqliteCapabilityPermissionStorage,
  CapabilityPermissions,
  enterpriseCapabilityProvided
} from '@keeco/execution-plane';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import {
  directoryCapabilityDefinitions,
  personalContactCapabilityDefinitions
} from '../packages/plugins/src/modules/directory/capabilities.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

let directory: string;
let db: SqliteDatabase;
let owner: Awaited<ReturnType<typeof ensureTestLocalOwner>>;
let runs: SqliteRunStore;
let permissions: CapabilityPermissions;
const definitions = [...directoryCapabilityDefinitions, ...personalContactCapabilityDefinitions];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'keeco-personal-directory-permissions-'));
  db = await SqliteDatabase.open(join(directory, 'store.sqlite'));
  owner = await ensureTestLocalOwner(db);
  runs = await SqliteRunStore.open(db);
  permissions = new CapabilityPermissions(
    await SqliteCapabilityPermissionStorage.open(db, runs),
    () =>
      definitions.map((definition) => ({
        ...definition,
        capability: definition.id,
        sideEffect: 'none',
        schema: { type: 'object', properties: {} },
        registered: true
      }))
  );
});

afterEach(async () => {
  await db?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

it.each(personalContactCapabilityDefinitions.map((definition) => definition.id))(
  'resolves the personal owner scope for %s independently of old settings',
  async (capability) => {
    const before = (await permissions.snapshot(owner.userId)).capabilities.find(
      (row) => row.id === capability
    )!;
    expect(before).toMatchObject({
      configured: false,
      enabled: false,
      canAuthorize: false,
      enterpriseProvided: false
    });
    expect(before.contexts.map((context) => context.kind)).toEqual(['personal']);
  }
);

it.each(directoryCapabilityDefinitions.map((definition) => definition.id))(
  'still excludes personal scope from enterprise operation %s',
  async (capability) => {
    const view = (await permissions.snapshot(owner.userId)).capabilities.find(
      (row) => row.id === capability
    )!;
    expect(view).toMatchObject({ enabled: false, canAuthorize: false, contexts: [] });
  }
);

it('offers personal directory operations without turning full access into undeclared use', async () => {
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
    tools: definitions.map(({ id }) => ({
      capability: id,
      capabilityVersion: '1.0.0',
      plugin: null,
      operations: ['read']
    })),
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  });
  const runId = newEntityId();
  await runs.submitRun({
    runId,
    taskId: newEntityId(),
    tenantId: owner.tenantId,
    workspaceId: 'personal',
    authority: 'isolated',
    idempotencyKey: runId,
    idempotencyDigest: runId,
    prompt: '',
    tools: definitions.map(({ id }) => id),
    budget,
    binding,
    principal,
    history: null,
    approvalMode: 'full_access',
    now: new Date()
  });
  await runs.advanceDriver(runId, 0, { status: 'running' }, new Date());
  const run = (await runs.getRun(runId))!;
  const offer = await permissions.offer(run, 'directory.read', {});
  expect(offer).toMatchObject({
    capability: 'directory.read',
    scope: { contextIds: [owner.userId] },
    canRemember: false
  });
  expect(await permissions.allowsTaskDelegation(run, offer!)).toBe(false);
  for (const definition of directoryCapabilityDefinitions)
    expect(await permissions.offer(run, definition.id, {})).toBeNull();
});

it('derives enterprise directory provenance from operation identity instead of the shared domain label', () => {
  const contexts = [
    { tenantId: 'personal', kind: 'personal' },
    { tenantId: 'enterprise', kind: 'organization' }
  ];
  for (const definition of personalContactCapabilityDefinitions)
    expect(enterpriseCapabilityProvided(definition, contexts)).toBe(false);
  for (const definition of directoryCapabilityDefinitions) {
    expect(enterpriseCapabilityProvided(definition, contexts)).toBe(true);
    expect(enterpriseCapabilityProvided(definition, contexts.slice(0, 1))).toBe(false);
  }
});
