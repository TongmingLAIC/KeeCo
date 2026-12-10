import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, Pool } from 'pg';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { postgresEngine } from '@keeco/storage';
import {
  A2APeerCredentialConflictError,
  InMemoryA2APeerApprovalStore,
  InMemoryA2APeerCredentialVault,
  SqlA2APeerApprovalStore,
  SqlA2APeerCredentialVault,
  SqlA2AProtocolStore,
  peerCredentialBinding,
  type A2APeerApprovalRecord,
  type A2APeerApprovalStore,
  type A2APeerCredentialRecord,
  type A2APeerCredentialVault,
  type SetPeerCredentialInput
} from '@keeco/protocol-a2a';

/**
 * P25b SqlA2AProtocolStore integration contract (review-3).
 *
 * RUN POLICY: this file NEVER connects on its own. It runs only when the
 * serial integrator (root) provides the explicit test configuration
 * KEECO_A2A_PG_TEST_URL=postgres://... pointing at the throwaway
 * instance; without it the suite skips. The author of P25b is forbidden
 * from any PG access, so this file is delivered unexecuted-by-author and
 * root's run is the authoritative evidence.
 *
 * ISOLATION POLICY: every run creates its own RANDOM EXCLUSIVE schemas
 * (p25b_a_<rand>, p25b_b_<rand>) and drops exactly those in the end. It
 * never touches public, a2a, or any other deployment's schema, and stores
 * no credentials (the URL comes from the runner's environment, not files).
 *
 * Coverage per review-3: cross-instance concurrency (one created / one wire
 * claim), digest conflict, subject/agent isolation, reopen over a new pool,
 * unknown-no-resend, failure/cancel facts with explicit-null clearing, and
 * TWO exclusive schemas isolation through each pool's search_path.
 */

const TEST_URL = process.env['KEECO_A2A_PG_TEST_URL'] ?? '';

const SUFFIX = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
const SCHEMA_A = `p25b_a_${SUFFIX}`;
const SCHEMA_B = `p25b_b_${SUFFIX}`;
// Module level: BOTH the approvals describe and the credential-vault describe
// (below it) address these scopes — a describe-local declaration is invisible
// to the sibling and fails at runtime with a ReferenceError.
const SCOPE_A = { tenantId: 'tenant-a', workspaceId: 'ws-1' };
const SCOPE_A2 = { tenantId: 'tenant-a', workspaceId: 'ws-2' };

/** A pool whose unqualified references resolve in `schema` only, as createPool configures. */
function schemaPool(schema: string): Pool {
  return new Pool({ connectionString: TEST_URL, options: `-c search_path=${schema}` });
}

function engineOf(pool: Pool) {
  return postgresEngine(pool, { detached: true });
}

function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`bad identifier: ${name}`);
  return `"${name}"`;
}

/** Isolated A2A protocol fixture. See migrations/0045_protocol_a2a.sql. */
const DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS a2a_inbound_intents (
     intent_id        text PRIMARY KEY,
     tenant_id        text NOT NULL,
     workspace_id     text NOT NULL,
     peer_key         text NOT NULL,
     message_id       text NOT NULL,
     request_digest   text NOT NULL,
     agent_key        text NOT NULL,
     context_id       text NOT NULL,
     local_submit_key text NOT NULL,
     external_task_id text,
     run_id           text,
     state            text NOT NULL,
     refusal_reason   text,
     created_at       timestamptz NOT NULL,
     updated_at       timestamptz NOT NULL,
     CONSTRAINT a2a_inbound_intents_identity UNIQUE (peer_key, message_id, agent_key)
   )`,
  `CREATE INDEX IF NOT EXISTS a2a_inbound_intents_peer_key_idx ON a2a_inbound_intents (peer_key)`,
  `CREATE TABLE IF NOT EXISTS a2a_task_bindings (
     external_task_id     text PRIMARY KEY,
     external_context_id  text NOT NULL,
     run_id               text NOT NULL,
     tenant_id            text NOT NULL,
     workspace_id         text NOT NULL,
     owner_subject_id     text NOT NULL,
     owner_subject_kind   text NOT NULL,
     agent_key            text NOT NULL,
     origin_message_id    text NOT NULL,
     origin_message_text  text,
     created_at           timestamptz NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS a2a_task_bindings_owner_idx
     ON a2a_task_bindings (tenant_id, workspace_id, owner_subject_id, owner_subject_kind)`,
  `CREATE TABLE IF NOT EXISTS a2a_outbound_intents (
     intent_id          text PRIMARY KEY,
     peer_id            text NOT NULL,
     message_id         text NOT NULL,
     tenant_id          text NOT NULL,
     workspace_id       text NOT NULL,
     owner_subject_id   text NOT NULL,
     owner_subject_kind text NOT NULL,
     scope_key          text NOT NULL,
     request_digest     text NOT NULL,
     local_submit_key   text NOT NULL,
     context_id         text NOT NULL,
     remote_task_id     text,
     state              text NOT NULL,
     remote_state       text,
     remote_terminal    boolean NOT NULL DEFAULT false,
     cancel_requested   boolean NOT NULL DEFAULT false,
     unknown_reason     text,
     failure_detail     text,
     send_attempts      integer NOT NULL DEFAULT 0,
     created_at         timestamptz NOT NULL,
     updated_at         timestamptz NOT NULL,
     CONSTRAINT a2a_outbound_intents_identity UNIQUE (peer_id, message_id, scope_key)
   )`,
  `CREATE INDEX IF NOT EXISTS a2a_outbound_intents_scope_idx
     ON a2a_outbound_intents (peer_id, scope_key)`,
  `CREATE INDEX IF NOT EXISTS a2a_outbound_intents_anchor_task_idx
     ON a2a_outbound_intents (peer_id, remote_task_id)`,
  `CREATE INDEX IF NOT EXISTS a2a_outbound_intents_anchor_context_idx
     ON a2a_outbound_intents (peer_id, context_id)`,
  `CREATE TABLE IF NOT EXISTS a2a_peer_cards (
     peer_id        text PRIMARY KEY,
     card_json      jsonb NOT NULL,
     card_version   text NOT NULL,
     credential_ref text,
     base_url       text NOT NULL,
     observed_at    timestamptz NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS a2a_observation_cursors (
     peer_id    text PRIMARY KEY,
     cursor     text NOT NULL,
     updated_at timestamptz NOT NULL
   )`,
  // P25b approved-peer authorization facts:
  // scope-owned approval rows, DISTINCT from the mutable a2a_peer_cards cache.
  `CREATE TABLE IF NOT EXISTS a2a_approved_peers (
     peer_id        text NOT NULL,
     tenant_id      text NOT NULL,
     workspace_id   text NOT NULL,
     card_json      jsonb NOT NULL,
     card_version   text NOT NULL,
     base_url       text NOT NULL,
     credential_ref text,
     revision       integer NOT NULL,
     enabled        boolean NOT NULL,
     revoked_at     timestamptz,
     approved_by    text NOT NULL,
     created_at     timestamptz NOT NULL,
     updated_at     timestamptz NOT NULL,
     CONSTRAINT a2a_approved_peers_identity UNIQUE (tenant_id, workspace_id, peer_id)
   )`,
  `CREATE INDEX IF NOT EXISTS a2a_approved_peers_scope_idx
     ON a2a_approved_peers (tenant_id, workspace_id)`,
  // P25b review1 outbound credential configuration: SEALED SecretsBox ciphertext only — the plaintext
  // header set never persists. Distinct from inbound machine credentials
  // (gateway_api_keys keeps irreversible hashes of tokens presented TO this
  // deployment and is never read by the A2A outbound side).
  `CREATE TABLE IF NOT EXISTS a2a_peer_credentials (
     tenant_id        text NOT NULL,
     workspace_id     text NOT NULL,
     peer_id          text NOT NULL,
     credential_ref   text NOT NULL,
     origin           text NOT NULL,
     sealed_headers   text NOT NULL,
     sealed_by_key_id text NOT NULL,
     revision         integer NOT NULL,
     revoked_at       timestamptz,
     created_by       text NOT NULL,
     created_at       timestamptz NOT NULL,
     updated_at       timestamptz NOT NULL,
     CONSTRAINT a2a_peer_credentials_identity UNIQUE (tenant_id, workspace_id, peer_id)
   )`,
  `CREATE INDEX IF NOT EXISTS a2a_peer_credentials_scope_idx
     ON a2a_peer_credentials (tenant_id, workspace_id)`
];

/** Creates ONE exclusive schema and applies the candidate DDL inside it. */
async function prepareSchema(schema: string): Promise<void> {
  const client = new Client({ connectionString: TEST_URL });
  await client.connect();
  try {
    await client.query(`CREATE SCHEMA ${quoteIdent(schema)}`);
    // search_path WITHOUT public: every CREATE below lands in THIS schema.
    await client.query(`SET search_path TO ${quoteIdent(schema)}`);
    for (const statement of DDL) await client.query(statement);
  } finally {
    await client.end();
  }
}

async function dropSchema(schema: string): Promise<void> {
  const client = new Client({ connectionString: TEST_URL });
  await client.connect();
  try {
    await client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
  } finally {
    await client.end();
  }
}

function outboundInput(
  overrides: Partial<Parameters<SqlA2AProtocolStore['recordOutboundIntent']>[0]> = {}
) {
  return {
    peerId: 'peer-1',
    messageId: 'pg-msg-1',
    tenantId: 'tenant-a',
    workspaceId: 'ws-1',
    ownerSubjectId: 'user-local',
    ownerSubjectKind: 'user' as const,
    scopeKey: 'tenant-a/ws-1/user/user-local',
    requestDigest: 'digest-v2-aaa',
    localSubmitKey: 'submit-key-1',
    contextId: 'ctx-1',
    now: new Date(),
    ...overrides
  };
}

function inboundInput(
  overrides: Partial<Parameters<SqlA2AProtocolStore['recordInboundIntent']>[0]> = {}
) {
  return {
    tenantId: 'tenant-a',
    workspaceId: 'ws-1',
    peerKey: 'tenant-z/ws-9/user/user-remote',
    messageId: 'pg-in-1',
    requestDigest: 'digest-v2-in',
    agentKey: 'echo',
    contextId: 'ctx-in-1',
    localSubmitKey: 'submit-in-1',
    now: new Date(),
    ...overrides
  };
}

describe.skipIf(TEST_URL === '')('P25b pg store: integration (exclusive schemas)', () => {
  let poolA: Pool;
  let poolB: Pool;
  let storeA: SqlA2AProtocolStore;
  let storeB: SqlA2AProtocolStore;

  beforeAll(async () => {
    await prepareSchema(SCHEMA_A);
    await prepareSchema(SCHEMA_B);
    poolA = schemaPool(SCHEMA_A);
    poolB = schemaPool(SCHEMA_B);
    storeA = new SqlA2AProtocolStore(engineOf(poolA));
    storeB = new SqlA2AProtocolStore(engineOf(poolB));
  }, 60_000);

  afterAll(async () => {
    await poolA?.end().catch(() => undefined);
    await poolB?.end().catch(() => undefined);
    // Drop EXACTLY the schemas this run created — nothing shared.
    await dropSchema(SCHEMA_A).catch(() => undefined);
    await dropSchema(SCHEMA_B).catch(() => undefined);
  }, 60_000);

  it('two exclusive schemas with the SAME input stay independent', async () => {
    const input = outboundInput({ messageId: 'pg-iso-1' });
    const inA = await storeA.recordOutboundIntent(input);
    const inB = await storeB.recordOutboundIntent(input);
    // Round 3 found the opposite (created/duplicate/sameIntent=true) when the
    // schema was hardcoded: both deployments collided on one table set.
    expect(inA.outcome).toBe('created');
    expect(inB.outcome).toBe('created');
    const readBackA = await storeA.getOutboundIntent({
      peerId: input.peerId,
      messageId: input.messageId,
      scopeKey: input.scopeKey
    });
    const readBackB = await storeB.getOutboundIntent({
      peerId: input.peerId,
      messageId: input.messageId,
      scopeKey: input.scopeKey
    });
    expect(readBackA?.intentId).not.toBe(readBackB?.intentId);
    expect(await storeA.snapshot()).toMatchObject({ outboundIntents: 1 });
    expect(await storeB.snapshot()).toMatchObject({ outboundIntents: 1 });
  });

  it('32 concurrent records of one outbound intent → exactly ONE created', async () => {
    const input = outboundInput({ messageId: 'pg-race-1' });
    const outcomes = await Promise.all(
      Array.from({ length: 32 }, () => storeA.recordOutboundIntent(input))
    );
    expect(outcomes.filter((o) => o.outcome === 'created')).toHaveLength(1);
    expect(outcomes.filter((o) => o.outcome === 'duplicate')).toHaveLength(31);
  });

  describe('task bindings: full-subject kind facts (round 3)', () => {
    const bindInput = (
      overrides: Partial<Parameters<SqlA2AProtocolStore['bindTask']>[0]> = {}
    ) => ({
      externalTaskId: 'pg-task-kind-1',
      externalContextId: 'pg-ctx-kind',
      runId: 'run-kind-1',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      ownerSubjectId: 'subject-collide',
      ownerSubjectKind: 'user' as const,
      agentKey: 'echo',
      originMessageId: 'pg-msg-kind-1',
      originMessageText: 'kind probe',
      now: new Date(),
      ...overrides
    });

    it('a same-string user/service id pair is TWO owners: listings never cross kinds', async () => {
      const userBind = await storeA.bindTask(bindInput({ externalTaskId: 'pg-task-kind-user' }));
      expect(userBind.outcome).toBe('bound');
      const serviceBind = await storeA.bindTask(
        bindInput({
          externalTaskId: 'pg-task-kind-service',
          ownerSubjectKind: 'service'
        })
      );
      expect(serviceBind.outcome).toBe('bound');

      // Kind-aware listing: each owner sees ONLY its own kind's bucket.
      const userView = await storeA.listTaskBindings({
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        ownerSubjectId: 'subject-collide',
        ownerSubjectKind: 'user',
        limit: 10
      });
      const serviceView = await storeA.listTaskBindings({
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        ownerSubjectId: 'subject-collide',
        ownerSubjectKind: 'service',
        limit: 10
      });
      expect(userView.map((b) => b.externalTaskId)).toEqual(['pg-task-kind-user']);
      expect(serviceView.map((b) => b.externalTaskId)).toEqual(['pg-task-kind-service']);
      expect(userView[0]?.ownerSubjectKind).toBe('user');
      expect(serviceView[0]?.ownerSubjectKind).toBe('service');

      // The id stays part of the identity: another id's service bucket is empty.
      const otherId = await storeA.listTaskBindings({
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        ownerSubjectId: 'someone-else',
        ownerSubjectKind: 'service',
        limit: 10
      });
      expect(otherId).toHaveLength(0);
    });

    it('rebinding an existing task id with a DIFFERENT owner kind never takes it over', async () => {
      const first = await storeA.bindTask(bindInput({ externalTaskId: 'pg-task-takeover' }));
      expect(first.outcome).toBe('bound');
      const rival = await storeA.bindTask(
        bindInput({ externalTaskId: 'pg-task-takeover', ownerSubjectKind: 'service' })
      );
      expect(rival.outcome).toBe('exists');
      // The original owner (kind included) is what survives.
      expect(rival.record.ownerSubjectKind).toBe('user');
      expect(rival.record.ownerSubjectId).toBe('subject-collide');
    });

    it('bindings with their kind facts survive a store reopen (new pool, same schema)', async () => {
      await storeA.bindTask(
        bindInput({ externalTaskId: 'pg-task-reopen', ownerSubjectKind: 'service' })
      );
      const reopenedPool = schemaPool(SCHEMA_A);
      try {
        const reopened = new SqlA2AProtocolStore(engineOf(reopenedPool));
        const read = await reopened.getTaskBinding('pg-task-reopen');
        expect(read?.ownerSubjectKind).toBe('service');
        expect(read?.ownerSubjectId).toBe('subject-collide');
        const listed = await reopened.listTaskBindings({
          tenantId: 'tenant-a',
          workspaceId: 'ws-1',
          ownerSubjectId: 'subject-collide',
          ownerSubjectKind: 'service',
          limit: 10
        });
        expect(listed.map((b) => b.externalTaskId)).toContain('pg-task-reopen');
      } finally {
        await reopenedPool.end();
      }
    });
  });

  it('32 concurrent claims → exactly ONE winner, sendAttempts stays 1 (no resend)', async () => {
    const created = await storeA.recordOutboundIntent(outboundInput({ messageId: 'pg-claim-1' }));
    if (created.outcome !== 'created') throw new Error(`expected created, got ${created.outcome}`);
    const claims = await Promise.all(
      Array.from({ length: 32 }, () =>
        storeA.claimOutboundSend({ intentId: created.record.intentId, now: new Date() })
      )
    );
    expect(claims.filter((c) => c.claimed)).toHaveLength(1);
    // An unknown outcome never re-arms the claim: verify-only recovery.
    await storeA.updateOutboundIntent({
      intentId: created.record.intentId,
      state: 'unknown',
      unknownReason: 'timeout',
      failureDetail: 'AbortError',
      now: new Date()
    });
    const reClaim = await storeA.claimOutboundSend({
      intentId: created.record.intentId,
      now: new Date()
    });
    expect(reClaim.claimed).toBe(false);
    expect(reClaim.record?.sendAttempts).toBe(1);
  });

  it('the same identity with a DIFFERENT digest is a conflict, never a silent replay', async () => {
    const first = await storeA.recordOutboundIntent(outboundInput({ messageId: 'pg-digest-1' }));
    expect(first.outcome).toBe('created');
    const changed = await storeA.recordOutboundIntent(
      outboundInput({ messageId: 'pg-digest-1', requestDigest: 'digest-v2-BBB' })
    );
    expect(changed.outcome).toBe('conflict');
    if (changed.outcome === 'conflict') expect(changed.reason).toBe('digest-mismatch');
  });

  it('another principal and another agent are INDEPENDENT identities', async () => {
    const alice = await storeA.recordOutboundIntent(
      outboundInput({
        messageId: 'pg-subject-1',
        ownerSubjectId: 'user-alice',
        scopeKey: 't/a/user/user-alice'
      })
    );
    const bob = await storeA.recordOutboundIntent(
      outboundInput({
        messageId: 'pg-subject-1',
        ownerSubjectId: 'user-bob',
        scopeKey: 't/b/user/user-bob'
      })
    );
    expect(alice.outcome).toBe('created');
    expect(bob.outcome).toBe('created'); // bob does NOT inherit alice's replay

    const echoIn = await storeA.recordInboundIntent(
      inboundInput({ messageId: 'pg-agent-1', agentKey: 'echo' })
    );
    const mathIn = await storeA.recordInboundIntent(
      inboundInput({ messageId: 'pg-agent-1', agentKey: 'math' })
    );
    expect(echoIn.outcome).toBe('created');
    expect(mathIn.outcome).toBe('created'); // agent_key is part of the identity
  });

  it('16 concurrent inbound records of one intent → exactly ONE created', async () => {
    const input = inboundInput({ messageId: 'pg-in-race-1' });
    const outcomes = await Promise.all(
      Array.from({ length: 16 }, () => storeA.recordInboundIntent(input))
    );
    expect(outcomes.filter((o) => o.outcome === 'created')).toHaveLength(1);
    expect(outcomes.filter((o) => o.outcome === 'duplicate')).toHaveLength(15);
  });

  it('failure and cancel facts persist, and explicit null CLEARS fields', async () => {
    const created = await storeA.recordOutboundIntent(outboundInput({ messageId: 'pg-facts-1' }));
    if (created.outcome !== 'created') throw new Error(`expected created, got ${created.outcome}`);
    const intentId = created.record.intentId;
    await storeA.claimOutboundSend({ intentId, now: new Date() });
    await storeA.updateOutboundIntent({
      intentId,
      state: 'unknown',
      unknownReason: 'network',
      failureDetail: 'TypeError',
      now: new Date()
    });
    await storeA.updateOutboundIntent({
      intentId,
      cancelRequested: true,
      remoteState: 'TASK_STATE_WORKING',
      now: new Date()
    });
    let record = await storeA.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'pg-facts-1',
      scopeKey: outboundInput().scopeKey
    });
    expect(record?.cancelRequested).toBe(true);
    expect(record?.unknownReason).toBe('network');
    expect(record?.failureDetail).toBe('TypeError');
    // Settling the unknown intent clears unknown_reason (explicit null).
    await storeA.updateOutboundIntent({
      intentId,
      state: 'terminal',
      remoteState: 'TASK_STATE_COMPLETED',
      remoteTerminal: true,
      unknownReason: null,
      failureDetail: null,
      now: new Date()
    });
    record = await storeA.getOutboundIntent({
      peerId: 'peer-1',
      messageId: 'pg-facts-1',
      scopeKey: outboundInput().scopeKey
    });
    expect(record?.unknownReason).toBeNull();
    expect(record?.failureDetail).toBeNull();
    expect(record?.remoteTerminal).toBe(true);
  });

  it('a REOPENED pool+store over the same schema reads the persisted facts', async () => {
    const input = outboundInput({ messageId: 'pg-reopen-1' });
    const created = await storeA.recordOutboundIntent(input);
    if (created.outcome !== 'created') throw new Error(`expected created, got ${created.outcome}`);
    await storeA.claimOutboundSend({ intentId: created.record.intentId, now: new Date() });
    await storeA.updateOutboundIntent({
      intentId: created.record.intentId,
      state: 'terminal',
      remoteState: 'TASK_STATE_COMPLETED',
      remoteTerminal: true,
      remoteTaskId: 'remote-task-9',
      now: new Date()
    });

    const reopenPool = schemaPool(SCHEMA_A);
    try {
      const reopened = new SqlA2AProtocolStore(engineOf(reopenPool));
      const record = await reopened.getOutboundIntent({
        peerId: input.peerId,
        messageId: input.messageId,
        scopeKey: input.scopeKey
      });
      expect(record?.state).toBe('terminal');
      expect(record?.remoteTaskId).toBe('remote-task-9');
      expect(record?.sendAttempts).toBe(1);
      // And a duplicate record over the reopened store sees the same fact.
      const again = await reopened.recordOutboundIntent(input);
      expect(again.outcome).toBe('duplicate');
    } finally {
      await reopenPool.end();
    }
  });

  it('precise anchor lookups see PAST any 1000-entry window (memory/PG synonym)', async () => {
    // Independent-review defect 2 at the STORE level: the anchor lookups the
    // ownership decisions rely on must be COMPLETE regardless of table size —
    // no newest-N window. The in-memory store computes the identical set by
    // full scan, so both stores back the same authorization semantics.
    // The anchor carries its OWN context: earlier tests in this schema also
    // wrote ctx-1 rows on peer-1, and the equality lookup must (correctly)
    // return them — expecting only the anchor there would test the WRONG
    // invariant. This test's window-overflow claim needs an exclusive context.
    const anchor = outboundInput({
      messageId: 'pg-anchor-1',
      contextId: 'anchor-ctx-beyond-window'
    });
    for (let i = 0; i < 1050; i += 1) {
      await storeA.recordOutboundIntent(
        outboundInput({
          messageId: `pg-fill-${i}`,
          ownerSubjectId: 'user-filler',
          scopeKey: 't/f/user/filler',
          contextId: `fill-ctx-${i}`
        })
      );
    }
    const created = await storeA.recordOutboundIntent(anchor);
    if (created.outcome !== 'created') throw new Error(`expected created, got ${created.outcome}`);
    await storeA.claimOutboundSend({ intentId: created.record.intentId, now: new Date() });
    await storeA.updateOutboundIntent({
      intentId: created.record.intentId,
      remoteTaskId: 'remote-anchor-task',
      now: new Date()
    });

    // By remote task — the real anchor is intent #1051, past any window.
    const byTask = await storeA.findOutboundIntentsByRemoteTask({
      peerId: 'peer-1',
      remoteTaskId: 'remote-anchor-task'
    });
    expect(byTask.map((r) => r.messageId)).toEqual(['pg-anchor-1']);
    const byTaskMine = await storeA.findOutboundIntentsByRemoteTask({
      peerId: 'peer-1',
      remoteTaskId: 'remote-anchor-task',
      scopeKey: anchor.scopeKey
    });
    expect(byTaskMine).toHaveLength(1);
    const byTaskForeign = await storeA.findOutboundIntentsByRemoteTask({
      peerId: 'peer-1',
      remoteTaskId: 'remote-anchor-task',
      scopeKey: 't/f/user/filler'
    });
    expect(byTaskForeign).toHaveLength(0); // another scope is never granted

    // By context — same completeness, same scope narrowing.
    const byContext = await storeA.findOutboundIntentsByContext({
      peerId: 'peer-1',
      contextId: anchor.contextId
    });
    expect(byContext.map((r) => r.messageId)).toEqual(['pg-anchor-1']);
    const byContextForeign = await storeA.findOutboundIntentsByContext({
      peerId: 'peer-1',
      contextId: anchor.contextId,
      scopeKey: 't/f/user/filler'
    });
    expect(byContextForeign).toHaveLength(0);
  }, 120_000);

  // ---- approved-peer authorization facts (P25b production outbound) ---------

  describe('approved peers: persistence, revocation, scope ownership, reopen', () => {
    /** Same peer card content, freshly parsed — PG jsonb compares STRUCTURALLY. */
    const CARD = () => ({
      name: 'Peer Agent',
      supportedInterfaces: [
        {
          url: 'https://peer.example/jsonrpc',
          protocolBinding: 'JSONRPC',
          tenant: '',
          protocolVersion: '1.0'
        }
      ],
      capabilities: {
        streaming: false,
        pushNotifications: false,
        extendedAgentCard: false,
        extensions: []
      },
      securitySchemes: {},
      securityRequirements: [],
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: [],
      signatures: []
    });

    function approveInput(
      overrides: Partial<Parameters<SqlA2APeerApprovalStore['approvePeer']>[0]> = {}
    ) {
      return {
        peerId: 'peer-ap-1',
        tenantId: SCOPE_A.tenantId,
        workspaceId: SCOPE_A.workspaceId,
        cardJson: CARD(),
        cardVersion: '1.0.0',
        baseUrl: 'https://peer.example',
        credentialRef: 'sealed-ref-ap-1',
        approvedBy: 'user-approver',
        now: new Date(),
        ...overrides
      };
    }

    function updateInput(
      overrides: Partial<Parameters<A2APeerApprovalStore['updatePeer']>[0]> = {}
    ) {
      return {
        peerId: 'peer-ap-1',
        tenantId: SCOPE_A.tenantId,
        workspaceId: SCOPE_A.workspaceId,
        now: new Date(),
        ...overrides
      };
    }

    it('persists approval facts; same-facts re-approval is idempotent (no revision bump)', async () => {
      const approvals = new SqlA2APeerApprovalStore(engineOf(poolA));
      const first = await approvals.approvePeer(approveInput());
      expect(first.revision).toBe(1);
      expect(first.enabled).toBe(true);
      expect(first.revokedAt).toBeNull();
      expect(first.credentialRef).toBe('sealed-ref-ap-1');
      expect(first.baseUrl).toBe('https://peer.example');
      // Re-approval with the SAME content (fresh object, equal structure — the
      // way a re-fetch of the same card would arrive) is the SAME approval.
      const again = await approvals.approvePeer(approveInput());
      expect(again.revision).toBe(1); // no bump: the facts never changed
      const read = await approvals.getPeerApproval({
        peerId: 'peer-ap-1',
        ...SCOPE_A
      });
      expect(read?.revision).toBe(1);
      expect(read?.cardVersion).toBe('1.0.0');
      const listed = await approvals.listPeerApprovals(SCOPE_A);
      expect(listed.filter((row) => row.peerId === 'peer-ap-1')).toHaveLength(1);
    });

    it('a CHANGED re-approval and an update both bump the revision (credential resolvers re-verify)', async () => {
      const approvals = new SqlA2APeerApprovalStore(engineOf(poolA));
      await approvals.approvePeer(approveInput());
      const changed = await approvals.approvePeer(
        approveInput({ credentialRef: 'sealed-ref-ap-2', cardVersion: '1.1.0' })
      );
      expect(changed.revision).toBe(2); // new facts: new revision
      expect(changed.credentialRef).toBe('sealed-ref-ap-2');
      const updated = await approvals.updatePeer(updateInput({ baseUrl: 'https://moved.example' }));
      expect(updated?.revision).toBe(3);
      expect(updated?.baseUrl).toBe('https://moved.example');
      // Explicit null CLEARS the credential reference (decommissioned key).
      const cleared = await approvals.updatePeer(updateInput({ credentialRef: null }));
      expect(cleared?.credentialRef).toBeNull();
      expect(cleared?.revision).toBe(4);
      // Update of an UNKNOWN peer is a clean null, not a fabrication.
      expect(
        await approvals.updatePeer(
          updateInput({ peerId: 'peer-never-approved', baseUrl: 'https://x.example' })
        )
      ).toBeNull();
    });

    it('revocation is terminal and durable; re-approval re-enables with a bumped revision', async () => {
      const approvals = new SqlA2APeerApprovalStore(engineOf(poolA));
      await approvals.approvePeer(approveInput({ peerId: 'peer-ap-r' }));
      const revoked = await approvals.revokePeer({
        peerId: 'peer-ap-r',
        ...SCOPE_A,
        now: new Date()
      });
      expect(revoked).toBe(true);
      const record = await approvals.getPeerApproval({ peerId: 'peer-ap-r', ...SCOPE_A });
      expect(record?.enabled).toBe(false);
      expect(record?.revokedAt).not.toBeNull();
      // Revocation DOES bump the revision: it is a fact change, and anything
      // sealed against the previous revision re-verifies against this one.
      expect(record?.revision).toBe(2);
      // Second revoke is a no-op false — revocation is terminal.
      expect(await approvals.revokePeer({ peerId: 'peer-ap-r', ...SCOPE_A, now: new Date() })).toBe(
        false
      );
      // Unknown peer revoke is false too.
      expect(await approvals.revokePeer({ peerId: 'peer-none', ...SCOPE_A, now: new Date() })).toBe(
        false
      );
      // Re-approving a revoked peer is a NEW approval: re-enabled, bump, clean.
      const revived = await approvals.approvePeer(approveInput({ peerId: 'peer-ap-r' }));
      expect(revived.enabled).toBe(true);
      expect(revived.revokedAt).toBeNull();
      expect(revived.revision).toBe(3);
    });

    it('approvals are SCOPE-OWNED: the same peerId in another workspace or schema is a different fact', async () => {
      const approvalsA = new SqlA2APeerApprovalStore(engineOf(poolA));
      const approvalsB = new SqlA2APeerApprovalStore(engineOf(poolB));
      await approvalsA.approvePeer(approveInput({ peerId: 'peer-ap-scope' }));
      // Same peerId, another WORKSPACE of the same tenant: its own row.
      await approvalsA.approvePeer(approveInput({ peerId: 'peer-ap-scope', ...SCOPE_A2 }));
      // And SCHEMA_B sees nothing of SCHEMA_A's approvals.
      const foreignScope = await approvalsA.getPeerApproval({
        peerId: 'peer-ap-scope',
        tenantId: 'tenant-b',
        workspaceId: 'ws-1'
      });
      expect(foreignScope).toBeNull();
      expect(await approvalsB.getPeerApproval({ peerId: 'peer-ap-scope', ...SCOPE_A })).toBeNull();
      // listPeerApprovals narrows to the asking scope only.
      const inA1 = await approvalsA.listPeerApprovals(SCOPE_A);
      const inA2 = await approvalsA.listPeerApprovals(SCOPE_A2);
      expect(inA1.filter((row) => row.peerId === 'peer-ap-scope')).toHaveLength(1);
      expect(inA2.filter((row) => row.peerId === 'peer-ap-scope')).toHaveLength(1);
      // Revoking in one scope leaves the other LIVE.
      await approvalsA.revokePeer({ peerId: 'peer-ap-scope', ...SCOPE_A, now: new Date() });
      const stillLive = await approvalsA.getPeerApproval({ peerId: 'peer-ap-scope', ...SCOPE_A2 });
      expect(stillLive?.enabled).toBe(true);
      expect(stillLive?.revokedAt).toBeNull();
    });

    it('a REOPENED store over a fresh pool reads the persisted approvals (durability)', async () => {
      const writer = new SqlA2APeerApprovalStore(engineOf(poolA));
      await writer.approvePeer(approveInput({ peerId: 'peer-ap-durable' }));
      await writer.revokePeer({ peerId: 'peer-ap-durable', ...SCOPE_A, now: new Date() });
      const reopenPool = schemaPool(SCHEMA_A);
      try {
        const reader = new SqlA2APeerApprovalStore(engineOf(reopenPool));
        const record = await reader.getPeerApproval({ peerId: 'peer-ap-durable', ...SCOPE_A });
        expect(record).not.toBeNull();
        expect(record?.enabled).toBe(false); // the revocation survived the reopen
        expect(record?.revokedAt).not.toBeNull();
      } finally {
        await reopenPool.end();
      }
    });

    it('memory and PG agree on the approval lifecycle (synonymy over a scripted sequence)', async () => {
      const pg = new SqlA2APeerApprovalStore(engineOf(poolA));
      const memory = new InMemoryA2APeerApprovalStore();
      // Tuple (not string[]): noUncheckedIndexedAccess would widen peers[i] to
      // string | undefined, which exactOptionalPropertyTypes rejects on the
      // Partial<input> helpers below.
      const peers = ['peer-syn-1', 'peer-syn-2'] as const;
      const semantic = (record: A2APeerApprovalRecord): unknown => ({
        revision: record.revision,
        enabled: record.enabled,
        revoked: record.revokedAt !== null,
        credentialRef: record.credentialRef,
        cardVersion: record.cardVersion,
        baseUrl: record.baseUrl
      });
      // Scripted sequence: approve both (one in ws-2), re-approve same facts,
      // update one credential, revoke one, re-approve the revoked one. Every
      // step must answer the SAME semantic result in both stores.
      const steps: Array<
        (store: A2APeerApprovalStore) => Promise<A2APeerApprovalRecord | boolean | null>
      > = [
        (store) => store.approvePeer(approveInput({ peerId: peers[0] })),
        (store) => store.approvePeer(approveInput({ peerId: peers[1], ...SCOPE_A2 })),
        (store) => store.approvePeer(approveInput({ peerId: peers[0] })),
        (store) =>
          store.updatePeer(updateInput({ peerId: peers[0], credentialRef: 'sealed-syn-2' })),
        (store) => store.revokePeer({ peerId: peers[0], ...SCOPE_A, now: new Date() }),
        (store) => store.approvePeer(approveInput({ peerId: peers[0] }))
      ];
      for (const step of steps) {
        const pgResult = await step(pg);
        const memResult = await step(memory);
        if (typeof pgResult === 'boolean' || typeof memResult === 'boolean') {
          expect(pgResult).toBe(memResult);
          continue;
        }
        if (pgResult === null || memResult === null) {
          expect(pgResult).toBe(memResult);
          continue;
        }
        expect(semantic(pgResult)).toEqual(semantic(memResult));
      }
      for (const peer of peers) {
        const scope = peer === 'peer-syn-2' ? SCOPE_A2 : SCOPE_A;
        const pgRecord = await pg.getPeerApproval({ peerId: peer, ...scope });
        const memRecord = await memory.getPeerApproval({ peerId: peer, ...scope });
        expect(pgRecord === null || memRecord === null ? pgRecord === memRecord : true).toBe(true);
        if (pgRecord && memRecord) expect(semantic(pgRecord)).toEqual(semantic(memRecord));
      }
    });
  });

  // ---- outbound credential vault (P25b review1: encrypted configuration) ----

  describe('peer credential vault: sealed persistence, rotation, revocation, scope ownership', () => {
    // Generated TEST master key (explicit management input fixture) — never
    // an environment variable, YAML inventory value, or a real secret.
    const box = new SecretsBox({ masterKey: generateMasterKey() });
    const PLAINTEXT = 'Bearer pg-peer-secret-plaintext';

    function sealFor(
      key: { tenantId: string; workspaceId: string; peerId: string },
      origin: string,
      credentialRef: string,
      revision: number,
      headers: Record<string, string> = { authorization: PLAINTEXT }
    ): string {
      return box.encrypt(
        JSON.stringify(headers),
        peerCredentialBinding({ ...key, origin, credentialRef, revision })
      );
    }

    function credInput(
      overrides: Partial<Parameters<A2APeerCredentialVault['setCredential']>[0]> = {}
    ): SetPeerCredentialInput {
      const merged = {
        tenantId: SCOPE_A.tenantId,
        workspaceId: SCOPE_A.workspaceId,
        peerId: 'peer-pcv-1',
        origin: 'https://peer.example',
        credentialRef: 'a2apeercred_pg_1',
        sealedByKeyId: box.activeKeyId,
        createdBy: 'user:admin-1',
        now: new Date(),
        expectedPriorRevision: null,
        ...overrides
      };
      // Default seal is computed from the MERGED key so scope-overriding
      // calls store a ciphertext honestly bound to the row they create;
      // explicit sealedHeaders (rotation fixtures) take precedence.
      const defaultSeal = sealFor(
        { tenantId: merged.tenantId, workspaceId: merged.workspaceId, peerId: merged.peerId },
        merged.origin,
        merged.credentialRef,
        1
      );
      return { sealedHeaders: defaultSeal, ...merged };
    }

    const semantic = (record: A2APeerCredentialRecord): unknown => ({
      credentialRef: record.credentialRef,
      origin: record.origin,
      revision: record.revision,
      revoked: record.revokedAt !== null
    });

    it('stores ONLY ciphertext (plaintext never at rest); guards create/rotate races', async () => {
      const vault = new SqlA2APeerCredentialVault(engineOf(poolA));
      const created = await vault.setCredential(credInput());
      expect(created.revision).toBe(1);
      expect(created.revokedAt).toBeNull();
      expect(created.sealedByKeyId).toBe(box.activeKeyId);
      // The stored value is real ciphertext of the plaintext, openable ONLY
      // under the exact binding — proving both sealing and no-at-rest-leak.
      const roundTrip = box.decrypt(
        created.sealedHeaders,
        peerCredentialBinding({
          tenantId: created.tenantId,
          workspaceId: created.workspaceId,
          peerId: created.peerId,
          origin: created.origin,
          credentialRef: created.credentialRef,
          revision: created.revision
        })
      );
      expect(JSON.parse(roundTrip) as Record<string, string>).toEqual({
        authorization: PLAINTEXT
      });
      expect(created.sealedHeaders).not.toContain('pg-peer-secret');
      // Direct SQL: the COLUMN itself carries no plaintext (belt and braces —
      // the store's own record view could theoretically mask a value).
      const raw = await poolA.query(
        `SELECT sealed_headers FROM ${quoteIdent(SCHEMA_A)}.a2a_peer_credentials WHERE peer_id = $1`,
        ['peer-pcv-1']
      );
      expect(raw.rows).toHaveLength(1);
      expect(String(raw.rows[0]!['sealed_headers'])).not.toContain('pg-peer-secret');
      // A duplicate CREATE conflicts (expectedPriorRevision null on an
      // existing row) — never a silent overwrite.
      await expect(vault.setCredential(credInput())).rejects.toBeInstanceOf(
        A2APeerCredentialConflictError
      );
      // A rotate with a STALE prior revision conflicts too.
      await expect(
        vault.setCredential(
          credInput({
            expectedPriorRevision: 41,
            sealedHeaders: sealFor(
              {
                tenantId: SCOPE_A.tenantId,
                workspaceId: SCOPE_A.workspaceId,
                peerId: 'peer-pcv-1'
              },
              'https://peer.example',
              'a2apeercred_pg_1',
              2
            )
          })
        )
      ).rejects.toBeInstanceOf(A2APeerCredentialConflictError);
      // The correctly guarded rotate bumps the revision and replaces the
      // ciphertext; the OLD value no longer opens under the new binding.
      const firstCiphertext = created.sealedHeaders;
      const rotated = await vault.setCredential(
        credInput({
          expectedPriorRevision: 1,
          credentialRef: 'a2apeercred_pg_2',
          sealedHeaders: sealFor(
            {
              tenantId: SCOPE_A.tenantId,
              workspaceId: SCOPE_A.workspaceId,
              peerId: 'peer-pcv-1'
            },
            'https://peer.example',
            'a2apeercred_pg_2',
            2,
            {
              authorization: 'Bearer pg-peer-secret-rotated'
            }
          )
        })
      );
      expect(rotated.revision).toBe(2);
      expect(rotated.credentialRef).toBe('a2apeercred_pg_2');
      expect(rotated.sealedHeaders).not.toBe(firstCiphertext);
      expect(() =>
        box.decrypt(
          firstCiphertext,
          peerCredentialBinding({
            tenantId: SCOPE_A.tenantId,
            workspaceId: SCOPE_A.workspaceId,
            peerId: 'peer-pcv-1',
            origin: 'https://peer.example',
            credentialRef: 'a2apeercred_pg_2',
            revision: 2
          })
        )
      ).toThrow();
      expect(rotated.sealedHeaders).not.toContain('pg-peer-secret');
    });

    it('revocation is terminal and durable across a reopened pool', async () => {
      const vault = new SqlA2APeerCredentialVault(engineOf(poolA));
      await vault.setCredential(credInput({ peerId: 'peer-pcv-r' }));
      expect(
        await vault.revokeCredential({ ...SCOPE_A, peerId: 'peer-pcv-r', now: new Date() })
      ).toBe(true);
      expect(
        await vault.revokeCredential({ ...SCOPE_A, peerId: 'peer-pcv-r', now: new Date() })
      ).toBe(false); // already terminal
      expect(
        await vault.revokeCredential({ ...SCOPE_A, peerId: 'peer-pcv-none', now: new Date() })
      ).toBe(false); // nothing to revoke
      const reopenPool = schemaPool(SCHEMA_A);
      try {
        const reader = new SqlA2APeerCredentialVault(engineOf(reopenPool));
        const record = await reader.getCredential({ ...SCOPE_A, peerId: 'peer-pcv-r' });
        expect(record).not.toBeNull();
        expect(record?.revokedAt).not.toBeNull(); // the revocation survived
      } finally {
        await reopenPool.end();
      }
    });

    it('configurations are SCOPE-OWNED: another workspace or schema sees nothing', async () => {
      const vaultA = new SqlA2APeerCredentialVault(engineOf(poolA));
      const vaultB = new SqlA2APeerCredentialVault(engineOf(poolB));
      await vaultA.setCredential(credInput({ peerId: 'peer-pcv-scope' }));
      await vaultA.setCredential(
        credInput({ peerId: 'peer-pcv-scope', ...SCOPE_A2, expectedPriorRevision: null })
      );
      expect(
        await vaultA.getCredential({
          tenantId: 'tenant-b',
          workspaceId: 'ws-1',
          peerId: 'peer-pcv-scope'
        })
      ).toBeNull();
      expect(await vaultB.getCredential({ ...SCOPE_A, peerId: 'peer-pcv-scope' })).toBeNull();
      // Revoking in ws-1 leaves ws-2 live.
      await vaultA.revokeCredential({ ...SCOPE_A, peerId: 'peer-pcv-scope', now: new Date() });
      expect(
        (await vaultA.getCredential({ ...SCOPE_A2, peerId: 'peer-pcv-scope' }))?.revokedAt
      ).toBeNull();
    });

    it('memory and PG agree on the vault lifecycle (synonymy)', async () => {
      const pg = new SqlA2APeerCredentialVault(engineOf(poolA));
      const memory = new InMemoryA2APeerCredentialVault();
      const peers = ['peer-pcv-syn-1', 'peer-pcv-syn-2'];
      const keyOf = (peer: string) => ({
        tenantId: SCOPE_A.tenantId,
        workspaceId: peer === 'peer-pcv-syn-2' ? SCOPE_A2.workspaceId : SCOPE_A.workspaceId,
        peerId: peer
      });
      const inputFor = (
        peer: string,
        headers: Record<string, string>,
        expectedPriorRevision: number | null,
        sealedRevision: number
      ): SetPeerCredentialInput => {
        const key = keyOf(peer);
        return {
          ...key,
          origin: 'https://peer.example',
          credentialRef: `ref-${peer}`,
          sealedHeaders: sealFor(
            key,
            'https://peer.example',
            `ref-${peer}`,
            sealedRevision,
            headers
          ),
          sealedByKeyId: box.activeKeyId,
          createdBy: 'user:admin-1',
          now: new Date(),
          expectedPriorRevision
        };
      };
      // approve → rotate → revoke one → read both.
      for (const store of [pg, memory] as const) {
        for (const peer of peers) {
          const created = await store.setCredential(
            inputFor(peer, { authorization: 'Bearer v1' }, null, 1)
          );
          expect(created.revision).toBe(1);
        }
        const first = await store.setCredential(
          inputFor(peers[0]!, { authorization: 'Bearer v2' }, 1, 2)
        );
        expect(first.revision).toBe(2);
        expect(await store.revokeCredential({ ...keyOf(peers[0]!), now: new Date() })).toBe(true);
      }
      for (const peer of peers) {
        const pgRecord = await pg.getCredential(keyOf(peer));
        const memRecord = await memory.getCredential(keyOf(peer));
        if (pgRecord && memRecord) expect(semantic(pgRecord)).toEqual(semantic(memRecord));
        else expect(pgRecord ?? memRecord).toBeNull();
      }
    });
  });
});
