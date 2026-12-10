import { migrateTestSchema, dropTestSchema } from './helpers/bounded-test-database.js';
/** D7: latest committed revision provenance. Written for unified verification; not run during development. */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { pgSessionStore } from '@keeco/session';
import { PgRunStore } from '@keeco/agent-runtime';
import { CapabilityPermissions, createSessionToolApprovalPolicy } from '@keeco/execution-plane';
import { authorizeOfficeUse } from '@keeco/plugins/documents';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const TENANT = 'approval-tenant';
const OWNER = 'document-owner';
const DOCUMENT = 'document-one';
type ReceiptLane = 'agent_calls' | 'native' | 'native-value';

async function fixture(lane: ReceiptLane) {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `session_approval_${randomBytes(8).toString('hex')}`;
  const pool = createPool({ ...config.database, schema }, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  const sessions = pgSessionStore(pool);
  const makeSession = async (sourceId: string) =>
    (
      await sessions.ensureSessionByAlias({
        tenantId: TENANT,
        workspaceId: 'default',
        sourceKind: 'channel',
        sourceId,
        ownerType: 'human',
        ownerId: OWNER,
        title: sourceId,
        now: new Date()
      })
    ).session.id;
  const sessionId = await makeSession('current-session');
  const foreignSessionId = await makeSession('foreign-session');
  const run = async (id: string, sid: string) => {
    await pool.query(
      `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,session_id)
       VALUES($1,$2,'default','test',$1,$1,'succeeded','{}','{}','{}',1,'null','null',now(),now(),$3)`,
      [id, TENANT, sid]
    );
  };
  await run('current-run', sessionId);
  await run('origin-run', sessionId);
  await run('foreign-run', foreignSessionId);
  const revision = async (version: number, content = `revision-${version}`) => {
    const digest = createHash('sha256').update(content).digest('hex');
    await pool.query(
      `INSERT INTO document_revisions(tenant_id,owner_user_id,document_id,version,content,content_digest,format,source_name)
       VALUES($1,$2,$3,$4,$5,$6,'markdown','document.md')`,
      [TENANT, OWNER, DOCUMENT, version, Buffer.from(content), digest]
    );
    return digest;
  };
  let callNumber = 0;
  const receipt = async (
    operation: string,
    version: number,
    digest: string,
    options: {
      succeeded?: boolean;
      runId?: string;
      outerOperation?: string;
      capability?: string;
    } = {}
  ) => {
    const id = `call-${++callNumber}`;
    const runId = options.runId ?? 'origin-run';
    const succeeded = options.succeeded ?? true;
    const result = { documentId: DOCUMENT, version, digest: `sha256:${digest}` };
    const capability = options.capability ?? 'office.use';
    if (lane === 'agent_calls') {
      await pool.query(
        `INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,capability_version,input,idempotency_key,generation,side_effect,result,created_at,updated_at)
         VALUES($1,$2,'task','tool',$3,$4,'1',$5,$1,1,'none',$6,now(),now())`,
        [
          id,
          runId,
          succeeded ? 'succeeded' : 'failed',
          capability,
          { operation, arguments: { documentId: DOCUMENT } },
          result
        ]
      );
    } else {
      await pool.query(
        `INSERT INTO agent_call_correlations(runtime_call_id,call_id,run_id,attempt_id,kind,provider_or_tool,dispatch_state,intent,receipt,receipt_recorded_at)
         VALUES($1,$1,$2,$1,'tool',$3,'completed',$4,$5,now())`,
        [
          id,
          runId,
          lane === 'native-value' ? `office.${operation}` : capability,
          {
            operation: options.outerOperation ?? 'unused',
            ...(lane === 'native-value' ? { executionPin: { capability, operation } } : {}),
            arguments: { operation, arguments: { documentId: DOCUMENT } }
          },
          {
            outcome: succeeded ? 'succeeded' : 'failed',
            result: lane === 'native-value' ? { isError: !succeeded, value: result } : result
          }
        ]
      );
    }
  };
  const policy = createSessionToolApprovalPolicy({
    runs: new PgRunStore(pool),
    officeUse: (invocation) =>
      authorizeOfficeUse(postgresEngine(pool, { detached: true }), invocation),
    permissions: new CapabilityPermissions(pool)
  });
  const waiver = (tenantId = TENANT) =>
    policy.waiver({
      runId: 'current-run',
      tenantId,
      mode: 'on_demand',
      capabilityId: 'office.use',
      arguments: { operation: 'transact', arguments: { documentId: DOCUMENT, commands: [] } }
    });
  return { pool, revision, receipt, waiver };
}

describePg('D7 Session document approval provenance', () => {
  it.each(['agent_calls', 'native', 'native-value'] as const)(
    '%s never substitutes same-session latest-write provenance for task consent',
    async (lane) => {
      const h = await fixture(lane);
      const v1 = await h.revision(1);
      await h.receipt('create', 1, v1);
      expect(await h.waiver()).toBeNull();
      const v2 = await h.revision(2);
      await h.receipt('transact', 2, v2, { capability: 'plugin.keeco-office' });
      expect(await h.waiver()).toBeNull();

      // Human commits invalidate the earlier AI creation/edit anchor.
      const v3 = await h.revision(3, 'human changed the document');
      expect(await h.waiver()).toBeNull();
      // Inspect can observe the current bytes but cannot claim to have authored them.
      // Native intent deliberately carries a misleading top-level operation.
      await h.receipt('inspect', 3, v3, { outerOperation: 'transact' });
      expect(await h.waiver()).toBeNull();
      await h.receipt('transact', 3, v3, { succeeded: false });
      expect(await h.waiver()).toBeNull();
      await h.receipt('transact', 3, v3, { runId: 'foreign-run' });
      expect(await h.waiver()).toBeNull();
      await h.receipt('transact', 3, '0'.repeat(64));
      expect(await h.waiver()).toBeNull();

      const v4 = await h.revision(4, 'AI writes again after explicit approval');
      await h.receipt('compose', 4, v4);
      expect(await h.waiver()).toBeNull();
      await h.revision(5, 'AI writes again after explicit approval');
      expect(await h.waiver()).toBeNull(); // Same digest, different human version.
      const v6 = await h.revision(6);
      await h.receipt('undo', 6, v6);
      expect(await h.waiver()).toBeNull();
      expect(await h.waiver('foreign-tenant')).toBeNull();
    }
  );
});
