import { Context } from '@keeco/cordis';
import { AuthorizationPortService, DELEGATION_RESOURCE_TYPE } from '@keeco/identity';
import { ConnectorToolTarget, createConnectorRunAuthority } from '@keeco/execution-plane';
import {
  ConnectionInvocationService,
  ConnectorRegistry,
  EgressService,
  type ConnectionCoreStore,
  type ConnectionIndexRecord
} from '@keeco/connections';
import { InMemoryCredentialStore } from '@keeco/credentials';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, type SqliteStatement } from '@keeco/storage';
import {
  InMemoryRunStore,
  SqliteRunStore,
  invocationOf,
  type RunStore
} from '@keeco/agent-runtime';

import { principal, dispatched, capability } from './helpers/run-connection-binding.js';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
for (const kind of ['memory', 'sqlite'] as const)
  describe(`run connection binding (${kind})`, () => {
    async function fixture(additional?: Parameters<typeof dispatched>[2]) {
      let reopen: () => Promise<RunStore>;
      let store: RunStore;
      let foreign: (() => RunStore) | undefined;
      if (kind === 'memory') {
        store = new InMemoryRunStore();
        reopen = async () => store;
      } else {
        const dir = await mkdtemp(join(tmpdir(), 'keeco-run-connection-'));
        let database = await SqliteDatabase.open(join(dir, 'ledger.sqlite'));
        cleanup.push(async () => {
          await database.close();
          await rm(dir, { recursive: true, force: true });
        });
        store = await SqliteRunStore.open(database);
        foreign = () =>
          new SqliteRunStore(database, { scope: 'foreign', localPublicationId: null });
        reopen = async () => {
          await database.close();
          database = await SqliteDatabase.open(join(dir, 'ledger.sqlite'));
          return SqliteRunStore.open(database);
        };
      }
      const claim = await dispatched(store, undefined, additional);
      const input = {
        runId: claim.run.id,
        callId: claim.call.id,
        attemptId: claim.attempt.id,
        generation: claim.run.leaseGeneration,
        bindingDigest: claim.run.binding!.closureDigest,
        connectorId: 'fixture',
        selection: { kind: 'local' as const, connectionId: newEntityId() }
      };
      return { store, reopen, claim, input, foreign };
    }
    it('honors a sealed legacy choice before the first sibling dispatch and isolates other providers', async () => {
      const selected = {
        connectorId: 'selected',
        connectionId: newEntityId(),
        ownerAccountId: principal.accountAuthentication!.accountId,
        visibility: 'personal' as const,
        accountLabel: 'Selected',
        grantedOperations: ['read']
      };
      const { store, reopen, input } = await fixture([
        selected,
        { ...selected, connectorId: 'other', connectionId: newEntityId() }
      ]);
      const scope = { providerId: 'fixture-provider', connectorIds: ['fixture', 'selected'] };
      const account = { scope, subject: 'verified' };
      const selection = { kind: 'local' as const, connectionId: selected.connectionId };
      expect(await store.getRunConnectionPin(input.runId, 'fixture', scope)).toEqual({ selection });
      expect(await store.bindRunConnection({ ...input, account })).toBeNull();
      expect(await store.bindRunConnection({ ...input, account, selection })).toEqual(selection);
      expect(await (await reopen()).getRunConnectionPin(input.runId, 'fixture', scope)).toEqual({
        selection,
        subject: account.subject
      });
    });
    it('reads legacy selections across the same provider but never across installations', async () => {
      const common = {
        visibility: 'personal' as const,
        accountLabel: null,
        grantedOperations: ['read']
      };
      const { store, reopen, input } = await fixture([
        {
          ...common,
          connectorId: 'sibling',
          connectionId: null,
          unbound: true,
          ownerAccountId: null
        },
        {
          ...common,
          connectorId: 'installed',
          connectionId: newEntityId(),
          accountLabel: 'Installed',
          ownerAccountId: principal.accountAuthentication!.accountId,
          storeBinding: {
            installationId: newEntityId(),
            itemId: newEntityId(),
            revisionId: newEntityId(),
            versionId: newEntityId(),
            artifactDigest: 'sha256:' + 'a'.repeat(64)
          }
        }
      ]);
      const scope = {
        providerId: 'fixture-provider',
        connectorIds: ['fixture', 'sibling', 'installed']
      };
      expect(await store.bindRunConnection(input)).toEqual(input.selection);
      const ledger = await reopen();
      expect(await ledger.getRunConnectionPin(input.runId, 'sibling', scope)).toEqual({
        selection: input.selection
      });
      expect(await ledger.getRunConnectionPin(input.runId, 'installed', scope)).toBeNull();
      const account = { scope, subject: 'verified' };
      expect(await ledger.bindRunConnection({ ...input, account })).toEqual(input.selection);
      expect(await ledger.getRunConnectionPin(input.runId, 'sibling', scope)).toEqual({
        selection: input.selection,
        subject: account.subject
      });
      expect(
        await ledger.bindRunConnection({ ...input, account: { scope, subject: 'replacement' } })
      ).toBeNull();
    });
    it('keeps the first connection across concurrent selections and reopening without rewriting the sealed binding', async () => {
      const { store, reopen, claim, input } = await fixture();
      const other = {
        ...input,
        selection: { kind: 'local' as const, connectionId: newEntityId() }
      };
      const results = await Promise.all([
        store.bindRunConnection(input),
        store.bindRunConnection(other)
      ]);
      expect(results[0]).toEqual(results[1]);
      expect(results[0]).toEqual(input.selection);
      const reopened = await reopen();
      expect(await reopened.getRunConnection(input.runId, input.connectorId)).toEqual(
        input.selection
      );
      expect(await reopened.bindRunConnection(other)).toEqual(input.selection);
      expect((await reopened.getRun(claim.run.id))!.binding).toEqual(claim.run.binding);
    });
    it.each(['callId', 'attemptId', 'bindingDigest', 'connectorId', 'generation'] as const)(
      'refuses a mismatched %s without publishing a pin',
      async (field) => {
        const { store, input } = await fixture();
        const forged = {
          ...input,
          [field]: field === 'generation' ? input.generation + 1 : newEntityId()
        };
        expect(await store.bindRunConnection(forged)).toBeNull();
        expect(await store.getRunConnection(input.runId, 'fixture')).toBeNull();
      }
    );
    it('refuses admission after cancellation and preserves an already bound reference for evidence', async () => {
      const { store, input } = await fixture();
      await store.bindRunConnection(input);
      await store.cancelRun(input.runId, new Date());
      expect(await store.bindRunConnection(input)).toBeNull();
      expect(await store.getRunConnection(input.runId, input.connectorId)).toEqual(input.selection);
    });

    if (kind === 'sqlite')
      it('refuses a foreign composition before writing a pin', async () => {
        const { store, input, foreign } = await fixture();
        await expect(foreign!().bindRunConnection(input)).rejects.toThrow(
          'Published plugin composition'
        );
        expect(await store.getRunConnection(input.runId, input.connectorId)).toBeNull();
      });
    it('retains the immutable connection across rewind generations while rejecting the old attempt', async () => {
      const { store, input, claim } = await fixture();
      await store.bindRunConnection(input);
      const checkpoint = await store.saveCheckpoint({
        id: newEntityId(),
        runId: input.runId,
        generation: input.generation,
        state: claim.run.driverState,
        reason: 'before-next-step',
        now: new Date()
      });
      const rewound = await store.rewindRun(input.runId, checkpoint.id, new Date());
      expect(rewound.outcome).toBe('rewound');
      expect(await store.bindRunConnection(input)).toBeNull();
      expect(await store.getRunConnection(input.runId, input.connectorId)).toEqual(input.selection);
    });
    it('shares the selected account across a provider when another appears and refuses replacement or revocation', async () => {
      const f = await fixture([
        {
          connectorId: 'sibling',
          connectionId: null,
          ownerAccountId: null,
          unbound: true,
          visibility: 'personal',
          accountLabel: null,
          grantedOperations: ['read']
        }
      ]);
      let store = f.store;
      const idA = newEntityId(),
        idB = newEntityId();
      let visible = 1;
      const rows: ConnectionIndexRecord[] = [idA, idB].map((connectionId) => ({
        connectionId,
        tenantId: principal.tenantId,
        userId: principal.subject.id,
        providerId: 'fixture-provider',
        providerAppId: null,
        externalAccountId: null,
        authMethod: 'secret-input',
        grantedScopes: [],
        enabledOperations: [],
        status: 'active',
        credentialRevision: 1,
        expiresAt: null,
        createdAt: '',
        updatedAt: ''
      }));
      const registry = new ConnectorRegistry();
      const operation = {
        id: 'read',
        version: '1.0.0',
        title: 'Read',
        effect: 'none' as const,
        requiredScopes: [],
        dataClasses: [],
        resourceType: 'fixture.resource',
        inputSchema: {},
        timeoutMs: 1000
      };
      let executions = 0;
      registry.provider({
        id: 'fixture-provider',
        title: 'Fixture',
        appTypes: ['product'],
        clientTypes: ['public'],
        authMethods: ['secret-input'],
        scopes: {},
        endpoints: { origins: ['https://fixture.invalid'] },
        hooks: {}
      });
      for (const id of ['fixture', 'sibling'])
        registry.connector({
          id,
          provider: 'fixture-provider',
          version: '1.0.0',
          operations: [operation],
          invoke: async () => {
            executions++;
            return {};
          }
        });
      const authorization = new AuthorizationPortService(new Context(), {
        hostAuthority: 'account'
      });
      const authorized: string[] = [];
      authorization.evaluator('fixture.resource', {
        authority: 'account',
        evaluate: async (request) => {
          authorized.push(request.resource.id!);
          return {
            effect: 'allow',
            decisionId: newEntityId(),
            policyVersion: 'fixture',
            expiresAt: null,
            obligations: []
          };
        }
      });
      const lane = new ConnectionInvocationService({
        registry,
        credentials: new InMemoryCredentialStore(),
        egress: new EgressService(new Context()),
        authorization,
        hostFacts: {
          profile: 'desktop',
          platform: 'darwin',
          arch: 'arm64',
          clis: {},
          publicIngress: false,
          loopbackCallback: true,
          keystore: 'keychain'
        },
        store: {
          listConnections: async () => rows.slice(0, visible),
          connectionOf: async (id: string) => rows.find((r) => r.connectionId === id) ?? null
        } as unknown as ConnectionCoreStore
      });
      async function execute(claim: Awaited<ReturnType<typeof dispatched>>) {
        const authority = createConnectorRunAuthority({
          store,
          hostAuthority: 'account',
          proofActive: async () => true,
          operationOf: () => operation
        });
        const unregister = authorization.evaluator(DELEGATION_RESOURCE_TYPE, authority.evaluator);
        const target = new ConnectorToolTarget({
          store,
          connections: () => null,
          connectionInvocation: () => lane,
          connectionPrincipalOf: (facts) => authority.principalOf(facts.runId)
        });
        try {
          const receipt = await target.execute({
            ...claim.command,
            input: { ...claim.command.input, invocation: invocationOf(claim, claim.attempt) }
          });
          await store.applyReceipt({ attemptId: claim.attempt.id, receipt, now: new Date() });
          return receipt;
        } finally {
          unregister();
          await target.close();
        }
      }
      async function nextCall(capabilityId = capability) {
        const now = new Date();
        await store.createCall({
          runId: f.claim.run.id,
          callId: newEntityId(),
          kind: 'tool',
          capabilityId,
          capabilityVersion: '1.0.0',
          input: {},
          idempotencyKey: newEntityId(),
          sideEffect: 'none',
          deadlineAt: new Date(Date.now() + 30000),
          now
        });
        const claim = await store.claimDispatch({ workerId: 'fixture', leaseTtlMs: 30000, now });
        if (!claim) throw new Error('next dispatch missing');
        return claim;
      }
      expect(await execute(f.claim)).toMatchObject({ outcome: 'succeeded' });
      visible = 2;
      store = await f.reopen();
      expect(await execute(await nextCall('connector.sibling.read'))).toMatchObject({
        outcome: 'succeeded'
      });
      expect(new Set(authorized)).toEqual(new Set([idA]));
      expect(await store.getRunConnection(f.claim.run.id, 'fixture')).toEqual({
        kind: 'local',
        connectionId: idA
      });
      expect(await store.getRunConnection(f.claim.run.id, 'sibling')).toEqual({
        kind: 'local',
        connectionId: idA
      });
      rows[0] = { ...rows[0]!, externalAccountId: newEntityId() };
      expect(await execute(await nextCall())).toMatchObject({
        outcome: 'failed',
        error: { code: 'connection_reauth' }
      });
      rows[0] = { ...rows[0]!, externalAccountId: null, status: 'revoked' };
      expect(await execute(await nextCall())).toMatchObject({
        outcome: 'failed',
        error: { code: 'connection_reauth' }
      });
      expect(executions).toBe(2);
    });
  });

it('upgrades the unchanged SQLite v1 ledger and preserves an in-flight run but refuses to guess its historical connection', async () => {
  const { runStoreMigrateStatements } = await import('@keeco/agent-runtime/portable');
  const dir = await mkdtemp(join(tmpdir(), 'keeco-pin-upgrade-'));
  let database = await SqliteDatabase.open(join(dir, 'ledger.sqlite'));
  cleanup.push(async () => {
    await database.close();
    await rm(dir, { recursive: true, force: true });
  });
  await database.migrate('agent-runtime', 1, runStoreMigrateStatements());
  // Reproduce the v1 writer without the new protocol admission statement.
  const v1 = (statements: readonly SqliteStatement[]) =>
    statements
      .filter((statement) => !statement.sql.includes('agent_run_connection_protocols'))
      .map(({ params, ...statement }) => ({
        ...statement,
        ...(params ? { params: [...params] } : {})
      }));
  const old = new SqliteRunStore({
    query: database.query.bind(database),
    coordinate: database.coordinate.bind(database),
    transact: (work) =>
      database.transact((tx) =>
        work({
          run: async (statements) => {
            const kept = v1(statements as readonly SqliteStatement[]);
            return kept.length ? tx.run(kept) : statements.map(() => ({ rows: [], changes: 0 }));
          }
        })
      ),
    transaction: (statements) => database.transaction(v1(statements as readonly SqliteStatement[]))
  });
  // The v1 dispatcher's own claim: the current one reads columns v1 lacks.
  const claim = await dispatched(old, async (call, now) => {
    const attemptId = newEntityId();
    await database.transaction([
      {
        sql: "UPDATE agent_outbox SET claimed = 1, claimed_by = 'fixture', claimed_at = ? WHERE call_id = ? AND claimed = 0",
        params: [now.toISOString(), call.id],
        expectRows: 1
      },
      {
        sql: `INSERT INTO agent_attempts (id, call_id, run_id, generation, target_id, status, lease_expires_at, dispatched_at)
          VALUES (?, ?, ?, ?, 'local-trusted', 'in-flight', ?, ?)`,
        params: [
          attemptId,
          call.id,
          call.runId,
          call.generation,
          new Date(now.getTime() + 30_000).toISOString(),
          now.toISOString()
        ]
      },
      {
        sql: "UPDATE agent_calls SET status = 'dispatched', attempt_count = attempt_count + 1, updated_at = ? WHERE id = ?",
        params: [now.toISOString(), call.id]
      }
    ]);
    const run = (await old.getRun(call.runId))!;
    const attempt = (await old.getAttempt(attemptId))!;
    const dispatchedCall = (await old.listCalls(call.runId)).find((item) => item.id === call.id)!;
    return { run, attempt, call: dispatchedCall, command: null as never };
  });
  const before = await old.getRun(claim.run.id);
  await database.close();
  database = await SqliteDatabase.open(join(dir, 'ledger.sqlite'));
  const upgraded = await SqliteRunStore.open(database);
  expect(await upgraded.getRun(claim.run.id)).toEqual(before);
  const selection = { kind: 'local' as const, connectionId: newEntityId() };
  expect(
    await upgraded.bindRunConnection({
      runId: claim.run.id,
      callId: claim.call.id,
      attemptId: claim.attempt.id,
      generation: claim.run.leaseGeneration,
      bindingDigest: claim.run.binding!.closureDigest,
      connectorId: 'fixture',
      selection
    })
  ).toBeNull();
  expect(
    (await database.query("SELECT version FROM keeco_schema_versions WHERE domain='agent-runtime'"))
      .rows[0]?.version
  ).toBe(11);
});
