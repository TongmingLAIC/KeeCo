import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { PgRunStore, buildExecutionBinding, executionValueDigest } from '@keeco/agent-runtime';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import type { NativeToolDispatchReference } from '@keeco/contracts';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const test = existsSync(configPath) ? it : it.skip;
test('observes a native dispatch through a separate PostgreSQL pool and refuses expired or replaced writers', async () => {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Isolated database required');
  const schema = `native_connector_${randomBytes(6).toString('hex')}`;
  const database = boundedTestDatabase(config.database, schema);
  const pool = createPool(database, () => {}),
    reader = createPool(database, () => {});
  try {
    await migrateTestSchema(pool, schema);
    const store = new PgRunStore(pool),
      observed = new PgRunStore(reader);
    const principal = {
      tenantId: newEntityId(),
      workspaceId: 'personal',
      subject: { kind: 'user' as const, id: newEntityId() },
      source: 'http-session' as const,
      delegatedBy: null,
      accountAuthentication: {
        kind: 'account-session' as const,
        accountId: newEntityId(),
        sessionId: newEntityId()
      }
    };
    const capability = 'connector.fixture.read';
    const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 };
    const binding = buildExecutionBinding({
      principal,
      agent: null,
      model: null,
      skills: [],
      budget,
      tools: [
        {
          capability,
          capabilityVersion: '1.0.0',
          plugin: null,
          operations: ['read'],
          connector: {
            connectorId: 'fixture',
            connectionId: null,
            unbound: true,
            ownerAccountId: null,
            visibility: 'personal',
            accountLabel: null,
            grantedOperations: ['read']
          }
        }
      ],
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    });
    const runId = newEntityId();
    await store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: principal.tenantId,
      workspaceId: principal.workspaceId,
      authority: 'isolated',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: '',
      tools: [capability],
      budget,
      binding,
      principal,
      history: null,
      executionKind: 'harness',
      now: new Date()
    });
    const ledger = new PgRunLedgerPort(pool);
    const runtimeSessionId = newEntityId();
    expect(
      (
        await ledger.claimQueuedRun({
          runId,
          runtimeSessionId,
          tenantId: principal.tenantId,
          workspaceId: principal.workspaceId,
          conversationId: newEntityId(),
          publicationId: 'isolated',
          generationId: 'isolated-generation',
          createdAt: new Date().toISOString()
        })
      ).claimed
    ).toBe(true);
    const ownership = (await ledger.resolveRunForSession(runtimeSessionId))!;
    const reference: NativeToolDispatchReference = {
      kind: 'native-tool',
      runId,
      runtimeSessionId,
      writerFence: ownership.writerFence,
      generation: (await store.getRun(runId))!.leaseGeneration,
      bindingDigest: binding.closureDigest,
      callId: `tool:${newEntityId()}`,
      attemptId: newEntityId()
    };
    const intent = {
      executionPin: { capability },
      arguments: { zz: 'original', a: { long: 2, b: 1 } },
      sideEffect: 'none' as const,
      schemaDigest: 'sha256:' + 'a'.repeat(64)
    };
    expect(
      await ledger.beginDispatch({
        ownership,
        callId: reference.callId,
        attemptId: reference.attemptId,
        providerOrTool: capability,
        kind: 'tool',
        intent
      })
    ).toMatchObject({ state: 'new' });
    expect(await observed.readNativeToolDispatch(reference)).toMatchObject({
      reference,
      capabilityId: capability,
      bindingDigest: binding.closureDigest,
      arguments: intent.arguments,
      sideEffect: 'none'
    });
    expect(await store.listCalls(runId)).toEqual([]);
    const requestInput = {
      reference: {
        kind: 'native-tool-preparation' as const,
        runId,
        runtimeSessionId,
        writerFence: reference.writerFence,
        generation: reference.generation,
        bindingDigest: reference.bindingDigest,
        callId: 'tool:waiting-for-connection'
      },
      capabilityId: capability,
      argumentsDigest: executionValueDigest(intent.arguments),
      schemaDigest: intent.schemaDigest,
      sideEffect: 'none' as const,
      requirement: {
        providerId: 'fixture-provider',
        providerTitle: 'Fixture',
        connectorId: 'fixture',
        operationId: 'read',
        operationTitle: 'Read',
        operationVersion: '1.0.0',
        requestedScopes: ['read'],
        authorizationScopes: ['offline_access'],
        scopeTitles: { read: 'Read', offline_access: 'Refresh access' },
        reason: 'none' as const,
        candidates: []
      },
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    };
    expect(await observed.readPreparedConnectionRequest(requestInput.reference)).toEqual({
      kind: 'absent'
    });
    const request = await store.recordConnectionRequest(requestInput);
    expect(request).toMatchObject({ status: 'pending', revision: 1, runId });
    expect(await observed.recordConnectionRequest(requestInput)).toEqual(request);
    expect(
      await observed.recordConnectionRequest({
        ...requestInput,
        requirement: {
          ...requestInput.requirement,
          authorizationScopes: [],
          scopeTitles: { read: 'Read' }
        }
      })
    ).toEqual(request);
    expect(await observed.listConnectionRequests(runId)).toEqual([request]);
    const { pgSessionStore } = await import('@keeco/session');
    const sessionId = newEntityId();
    await pgSessionStore(pool).createSession({
      sessionId,
      tenantId: principal.tenantId,
      workspaceId: principal.workspaceId,
      ownerType: 'human',
      ownerId: principal.subject.id,
      title: 'Isolated discovery',
      now: new Date()
    });
    await pool.query('UPDATE agent_runs SET session_id=$1 WHERE id=$2', [sessionId, runId]);
    const requestScope = {
      tenantId: principal.tenantId,
      workspaceId: principal.workspaceId,
      sessionId,
      userId: principal.subject.id
    };
    expect(await observed.listSessionConnectionRequestRunIds(requestScope)).toEqual([runId]);
    for (const key of ['tenantId', 'workspaceId', 'sessionId', 'userId'] as const)
      expect(
        await observed.listSessionConnectionRequestRunIds({ ...requestScope, [key]: newEntityId() })
      ).toEqual([]);
    await pool.query('UPDATE agent_runs SET session_id=NULL WHERE id=$1', [runId]);

    expect(await observed.readPreparedConnectionRequest(requestInput.reference)).toEqual({
      kind: 'request',
      request,
      expired: false
    });
    expect(await observed.readNativeConnectionChoice(reference)).toEqual({ kind: 'absent' });
    expect(
      await observed.recordConnectionRequest({
        ...requestInput,
        argumentsDigest: 'sha256:' + 'c'.repeat(64)
      })
    ).toBeNull();
    const answer = {
      preparation: requestInput,
      requestId: request!.id,
      expectedRevision: 1,
      actor: request!.owner,
      response: {
        kind: 'selected' as const,
        selection: { kind: 'local' as const, connectionId: newEntityId() }
      }
    };
    const responses = await Promise.all([
      store.respondConnectionRequest(answer),
      observed.respondConnectionRequest({ ...answer, response: { kind: 'dismissed' } })
    ]);
    expect(responses.filter(Boolean)).toHaveLength(1);
    const winner = responses.find(Boolean)!;
    expect(
      await observed.respondConnectionRequest({ ...answer, response: winner.response! })
    ).toEqual(winner);
    expect(
      await observed.respondConnectionRequest({
        ...answer,
        actor: { ...answer.actor, id: newEntityId() }
      })
    ).toBeNull();
    const delayedPreparation = {
      ...requestInput,
      requirement: {
        ...requestInput.requirement,
        candidates: [
          { kind: 'local' as const, connectionId: newEntityId(), label: 'Another account' }
        ]
      },
      reference: { ...requestInput.reference, callId: 'tool:answer-delayed' }
    };
    const delayedRequest = (await store.recordConnectionRequest(delayedPreparation))!;
    await pool.query(`CREATE FUNCTION delay_connection_response() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(0.8); RETURN NEW; END $$`);
    await pool.query(
      "CREATE TRIGGER delay_connection_response BEFORE UPDATE ON agent_run_connection_requests FOR EACH ROW WHEN (NEW.status='dismissed') EXECUTE FUNCTION delay_connection_response()"
    );
    await pool.query(
      "UPDATE agent_session_mappings SET lease_expires_at=clock_timestamp()+interval '600 milliseconds' WHERE run_id=$1",
      [runId]
    );
    expect(
      await observed.respondConnectionRequest({
        preparation: delayedPreparation,
        requestId: delayedRequest.id,
        expectedRevision: 1,
        actor: delayedRequest.owner,
        response: { kind: 'dismissed' }
      })
    ).toBeNull();
    expect(
      (
        await pool.query(
          'SELECT status,revision,response FROM agent_run_connection_requests WHERE id=$1',
          [delayedRequest.id]
        )
      ).rows[0]
    ).toMatchObject({ status: 'pending', revision: 1, response: null });
    await pool.query('DROP TRIGGER delay_connection_response ON agent_run_connection_requests');
    await pool.query(
      "UPDATE agent_session_mappings SET lease_expires_at=clock_timestamp()+interval '1 minute' WHERE run_id=$1",
      [runId]
    );
    await pool.query(`CREATE FUNCTION delay_connection_request() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(0.8); RETURN NEW; END $$`);
    await pool.query(
      'CREATE TRIGGER delay_connection_request BEFORE INSERT ON agent_run_connection_requests FOR EACH ROW EXECUTE FUNCTION delay_connection_request()'
    );
    await pool.query(
      "UPDATE agent_session_mappings SET lease_expires_at=clock_timestamp()+interval '600 milliseconds' WHERE run_id=$1",
      [runId]
    );
    const expiredInput = {
      ...delayedPreparation,
      reference: { ...requestInput.reference, callId: 'tool:expires-while-writing' }
    };
    expect(await observed.recordConnectionRequest(expiredInput)).toBeNull();
    expect(
      (
        await pool.query(
          'SELECT id FROM agent_run_connection_requests WHERE run_id=$1 AND call_id=$2',
          [runId, expiredInput.reference.callId]
        )
      ).rows
    ).toEqual([]);
    await pool.query('DROP TRIGGER delay_connection_request ON agent_run_connection_requests');
    await pool.query(
      "UPDATE agent_session_mappings SET lease_expires_at=clock_timestamp()+interval '1 minute' WHERE run_id=$1",
      [runId]
    );
    const requestDispatch = {
      ...reference,
      callId: requestInput.reference.callId,
      attemptId: newEntityId()
    };
    expect(
      await ledger.beginDispatch({
        ownership,
        callId: requestDispatch.callId,
        attemptId: requestDispatch.attemptId,
        providerOrTool: capability,
        kind: 'tool',
        intent
      })
    ).toMatchObject({ state: 'new' });
    expect(await observed.readPreparedConnectionRequest(requestInput.reference)).toBeNull();
    expect(await observed.readNativeConnectionChoice(requestDispatch)).toEqual(
      winner.response?.kind === 'selected'
        ? { kind: 'selected', selection: winner.response.selection, expiresAt: request!.expiresAt }
        : null
    );
    const input = {
      ...reference,
      native: reference,
      connectorId: 'fixture',
      selection: { kind: 'local' as const, connectionId: newEntityId() }
    };
    const winners = await Promise.all([
      store.bindRunConnection(input),
      observed.bindRunConnection({
        ...input,
        selection: { kind: 'local', connectionId: newEntityId() }
      })
    ]);
    expect(winners[0]).not.toBeNull();
    expect(winners[0]).toEqual(winners[1]);
    expect(await observed.getRunConnection(runId, 'fixture')).toEqual(winners[0]);
    await pool.query('DELETE FROM agent_run_connections WHERE run_id=$1', [runId]);
    // The INSERT itself can wait beyond the writer lease, even after lock-time checks.
    await pool.query(`CREATE FUNCTION delay_native_pin() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(0.8); RETURN NEW; END $$`);
    await pool.query(
      'CREATE TRIGGER delay_native_pin BEFORE INSERT ON agent_run_connections FOR EACH ROW EXECUTE FUNCTION delay_native_pin()'
    );
    await pool.query(
      "UPDATE agent_session_mappings SET lease_expires_at=clock_timestamp()+interval '600 milliseconds' WHERE run_id=$1",
      [runId]
    );
    expect(await observed.bindRunConnection(input)).toBeNull();
    expect(await store.getRunConnection(runId, 'fixture')).toBeNull();
    await pool.query('DROP TRIGGER delay_native_pin ON agent_run_connections');

    await pool.query(
      "UPDATE agent_session_mappings SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE run_id=$1",
      [runId]
    );
    expect(await observed.readNativeToolDispatch(reference)).toBeNull();
    const { writerFence: _old, ...claim } = ownership;
    expect((await ledger.claimWriter(claim)).claimed).toBe(true);
    expect(await observed.readNativeToolDispatch(reference)).toBeNull();
  } finally {
    await reader.end();
    await dropTestSchema(pool, schema);
    await pool.end();
  }
});
