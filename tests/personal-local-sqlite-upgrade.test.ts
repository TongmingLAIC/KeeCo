import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { openSqliteLocalOwnerStore } from '@keeco/identity';
import { SecretsAccess } from '@keeco/secrets';
import { SqliteDatabase, type SqliteStatement } from '@keeco/storage/local';
import { startPersonalLocal } from '../apps/api/src/local-entry.js';
import { SecretsAccessOutboundSealer } from '../apps/api/src/outbound-enrollment.js';

// The latest step of each domain the previous release shipped, where this
// source has more. A domain absent here shipped every step it has now.
const RELEASED: Record<string, number> = {
  'account-claim': 1,
  ako: 1,
  asr: 2,
  credentials: 1,
  'file-catalog': 1,
  genui: 2,
  'global-tags': 2,
  highlights: 1,
  identity: 13,
  'installed-mcp': 1,
  'mcp-input-decisions': 1,
  'model-video-jobs': 1,
  'monthly-budget': 2,
  'platform-branding': 2,
  'project-shell': 1,
  'resource-budgets': 3,
  'session-creations': 1,
  'session-companion-run-retirement': 3,
  'session-meetings': 4,
  'session-optimizations': 1,
  'session-resources': 1,
  sessions: 10,
  'skill-hub': 1,
  'skill-publications': 1,
  sync: 2,
  'usage-ledger': 1,
  'workflow-executions': 2,
  'agent-platform-tables': 0,
  'artifact-columns': 0,
  'core-memory-columns': 0,
  'data-generation-columns': 0,
  'document-collaboration-updated-at': 0,
  'document-collaboration-updated-at-required': 0,
  'document-working-files': 0,
  'document-relational': 0,
  'document-relational-views': 0,
  'enterprise-auth-setting-columns': 0,
  'execution-grants': 0,
  'feedback-record-triage': 0,
  'file-catalog-directory-effects': 0,
  'highlight-memory-retention': 0,
  'interaction-tables': 0,
  'local-resource-file-versions': 0,
  'local-resource-files': 0,
  'model-catalog-tables': 0,
  'model-publication-revision-created-at': 0,
  'personal-memory-entries': 0,
  'platform-branding-snapshots': 0,
  'platform-login-host-columns': 0,
  'resident-agent-run-guard': 0,
  'resident-agents': 0,
  'session-workspaces': 0,
  'skill-relational': 0,
  'standard-plugin-tables': 0,
  'standard-skill-owners': 2
};

const key = randomBytes(32);
const hostKey = {
  id: 'upgrade',
  state: async () => 'available' as const,
  current: async () => ({ keyId: 'upgrade', key: new Uint8Array(key) }),
  historical: async () => null,
  close: async () => {}
};
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function boot(root: string) {
  const host = await startPersonalLocal(
    configSchema.parse({
      identity: { mode: 'local-default', localOrigin: 'http://127.0.0.1', cookieName: 'upgrade' },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    { admissionRuns: true, userTerminalHome: join(root, 'home'), hostKey }
  );
  await host.close();
}

/** Boots the host and returns every step it applied. */
async function bootRecording(root: string) {
  const applied: {
    domain: string;
    version: number;
    statements: SqliteStatement[];
    rebuild: boolean;
  }[] = [];
  const migrate = SqliteDatabase.prototype.migrate;
  const spy = vi.spyOn(SqliteDatabase.prototype, 'migrate').mockImplementation(async function (
    this: SqliteDatabase,
    domain,
    version,
    statements,
    options
  ) {
    const current = Number(
      (await this.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [domain]))
        .rows[0]?.['version'] ?? 0
    );
    await migrate.call(this, domain, version, statements, options);
    if (current < version)
      applied.push({
        domain,
        version,
        statements: structuredClone(statements),
        rebuild: options?.rebuild === true
      });
  });
  try {
    await boot(root);
  } finally {
    spy.mockRestore();
  }
  return applied;
}

async function inspect<T>(root: string, read: (db: SqliteDatabase) => Promise<T>): Promise<T> {
  const db = await SqliteDatabase.open(join(root, 'data', 'keeco.sqlite3'));
  try {
    return await read(db);
  } finally {
    await db.close();
  }
}

const schemaVersions = (db: SqliteDatabase) =>
  db
    .query('SELECT domain, version FROM keeco_schema_versions ORDER BY domain')
    .then((result) => result.rows);

const ms = Date.parse('2026-11-01T08:00:00.000Z');

const releasedPluginOwner = { kind: 'local-owner', id: 'released-owner' };
const releasedPluginState = {
  packages: [
    {
      id: 'pp1',
      tenantId: 't1',
      sourceNamespace: 'agent-plugins',
      packageKey: 'released-plugin',
      version: `content:sha256:${'0'.repeat(64)}`,
      digest: `sha256:${'0'.repeat(64)}`,
      kind: 'agent-plugins',
      trust: 'untrusted',
      manifest: { originalVersion: '1.0.0' },
      dependencies: [],
      status: 'available',
      createdAt: '2026-11-01T08:00:00.000Z',
      owner: releasedPluginOwner
    }
  ],
  installations: [
    {
      id: 'pi1',
      tenantId: 't1',
      packageId: 'pp1',
      scopeKind: 'user',
      scopeId: 'u1',
      desiredState: 'disabled',
      observedState: 'installed_disabled',
      controlVersion: 2,
      idempotencyKey: 'install-pi1',
      activatedAt: null,
      revokedAt: null,
      revokeReason: null,
      lastError: null,
      createdAt: '2026-11-01T08:00:00.000Z',
      updatedAt: '2026-11-01T08:00:00.000Z',
      owner: releasedPluginOwner
    }
  ],
  revisions: [],
  imports: [],
  controls: [
    {
      installationId: 'pi1',
      tenantId: 't1',
      phase: 'idle',
      operationId: null,
      operation: null,
      targetPackageId: null,
      acquisitions: [],
      reason: null
    }
  ],
  audits: []
};

/** Rows the previous release wrote, in its column layout. */
const releasedRows: SqliteStatement[] = [
  { sql: "INSERT INTO identity_tenants(id,name,created_at) VALUES('t1','Released','2026-11-01')" },
  {
    sql: "INSERT INTO identity_users(id,tenant_id,email,display_name,created_at,updated_at) VALUES('u1','t1','u1@example.com','U1','2026-11-01','2026-11-01')"
  },
  {
    sql: "INSERT INTO identity_tenant_roles(id,tenant_id,name,permission_template,created_at) VALUES('r1','t1','Reviewer','viewer','2026-11-01')"
  },
  {
    sql: "INSERT INTO identity_tenant_role_assignments(id,tenant_id,user_id,role_id,created_at) VALUES('a1','t1','u1','r1','2026-11-01')"
  },
  {
    sql: "INSERT INTO identity_audit_log(tenant_id,actor_kind,actor_subject_id,action,resource_type,resource_id,created_at) VALUES('t1','host','d1','peer.invitation.create','peer_invitation','i0','2026-11-01T08:00:00.000Z')"
  },
  {
    sql: "INSERT INTO identity_service_accounts(id,tenant_id,owner_user_id,name,scopes,endpoint_scope,created_at,updated_at) VALUES('sa1','t1','u1','Robot','[\"read\"]','[\"e1\"]','2026-11-01','2026-11-01')"
  },
  {
    sql: `INSERT INTO usage_events(id,tenant_id,request_id,created_at,record) VALUES('ue1','t1','req1','2026-11-01T08:00:00.000Z',
      '{"modelId":"m1","protocol":"openai","status":"succeeded","usage":{"promptTokens":3,"completionTokens":4,"totalTokens":7},"costMicros":1500000}')`
  },
  {
    sql: `INSERT INTO model_video_jobs(id,tenant_id,user_id,model_identifier,idempotency_key,record) VALUES('v1','t1','u1','m1','k1','{"state":"succeeded","reservationId":"rv1"}')`
  },
  {
    sql: `INSERT INTO session_surfaces VALUES('s1','t1','ss1',2,'{"rendererKey":"card","components":[],"audience":"members"}')`
  },
  {
    sql: `INSERT INTO surface_action_executions(action_token,tenant_id,session_id,surface_id,outcome,executed_at,projected_at) VALUES('at1','t1','ss1','s1','done',${ms},${ms})`
  },
  {
    sql: `INSERT INTO skill_publication_revisions VALUES('t1','rd1','{"skillId":"sk1","revisionId":"sr1","sourceDigest":"a","manifestDigest":"b","entryContentDigest":"c"}')`
  },
  {
    sql: `INSERT INTO resource_budget_reservations(id,tenant_id,bucket,amount,actual,window_ms,settled,expires_at) VALUES('b1','t1','tokens',5,5,60000,1,${ms + 365 * 86_400_000})`
  },
  {
    sql: `INSERT INTO platform_login_hosts VALUES('h1','released.example','{"is_default":false,"display_name":"Released","created_at":"2026-11-01T08:00:00.000Z","updated_at":"2026-11-01T08:00:00.000Z"}')`
  },
  {
    sql: `INSERT INTO platform_branding_profiles VALUES('h1',3,'{"profileKey":"released","companyName":"Released Co","updatedAt":"2026-11-01T08:00:00.000Z"}')`
  },
  {
    sql: `INSERT INTO branding_audit_log(tenant_id,actor_user_id,action,resource_type,resource_id,ip_address,user_agent,payload,created_at) VALUES('t1','u1','branding.update','platform_branding','h1','127.0.0.1','test','{}','2026-11-01T08:00:00.000Z')`
  },
  {
    sql: `INSERT INTO enterprise_auth_settings VALUES('t1','feishu','{"enabled":true,"client_id":"c1","created_at":"2026-11-01","updated_at":"2026-11-01"}')`
  },
  {
    sql: `INSERT INTO artifacts(id,tenant_id,status,updated_at,record) VALUES('ar1','t1','available',${ms},'{"name":"a.txt","mediaType":"text/plain","sizeBytes":1,"createdBy":"u1"}')`
  },
  {
    sql: `INSERT INTO artifact_handoff_staging VALUES('x1','t1','u1','ar1','d','{}','p1'),('x2','t1','u1','ar1','d','{}',NULL)`
  },
  {
    sql: `INSERT INTO workflow_executions(id,tenant_id,workflow_id,runtime_authority,runtime_revision_id,runtime_revision_digest,workflow_plan_digest,trigger_id,trigger_kind,created_by,input,status,created_at,updated_at)
      VALUES('w1','t1','wf1','production','rv','rd','pd','tr','manual','u1','{}','succeeded','2026-11-01','2026-11-01')`
  },
  {
    sql: `INSERT INTO sessions(id,tenant_id,workspace_id,owner_id,title,created_at,updated_at) VALUES('ss1','t1','w1','u1','Released',${ms},${ms + 1})`
  },
  {
    sql: `INSERT INTO session_resource_links VALUES('l1','t1','ss1','output','res1','v1','src','members',NULL,NULL,${ms},NULL)`
  },
  {
    sql: `INSERT INTO artifact_validations VALUES('t1','ss1','res1','v1','valid','[{"toContentRef":"c1"}]',NULL,'u1',${ms})`
  },
  {
    sql: `INSERT INTO session_delivery_manifests(id,tenant_id,session_id,items,targets,receipts,executing_targets,created_at,updated_at)
      VALUES('m1','t1','ss1','[]','[]','[{"targetId":"tg1","outcome":"delivered"}]','["tg2"]',${ms},${ms})`
  },
  {
    sql: `INSERT INTO account_claim_plans VALUES('cp1','t1','d','{"from":{"accountId":"acc1"},"to":{"accountId":"acc2"}}',${ms})`
  },
  { sql: `INSERT INTO account_claim_receipts VALUES('cp1','st1','applied','{}',${ms})` },
  { sql: `INSERT INTO sync_cursors VALUES('t1','user','u1','doc','r1','c1','cur',${ms})` },
  { sql: `INSERT INTO sync_tombstones VALUES('t1','doc','r2','1',${ms},${ms + 86_400_000})` },
  {
    sql: `INSERT INTO sync_pending_ops(tenant_id,request_key,digest,resource_kind,resource_id,operation,payload,created_at,outcome,settled_at)
      VALUES('t1','rk1','d','doc','r1','upsert','{}',${ms},'applied',${ms})`
  },
  { sql: `INSERT INTO sync_authorizations VALUES('t1',4,${ms})` },
  { sql: `INSERT INTO skill_owner_state VALUES('t1',3,'{}')` },
  {
    sql: `INSERT INTO highlights VALUES('hl1','t1','u1','session_item:ss1:gone:h','{"scope":{"kind":"session","id":"ss1"},"type":"quote","title":"Released","note":"n","source":{"kind":"session_item","id":"gone"},"createdAt":"2026-11-01T08:00:00.000Z"}')`
  },
  { sql: `INSERT INTO document_collaboration_states VALUES('t1','u1','doc1',2,'{}')` },
  {
    sql: `INSERT INTO file_catalog_state VALUES('t1','u1',2,'{"folders":{"f1":{"name":"Plans","parentId":null,"at":"2026-11-01T08:00:00.000Z"}},"placements":{"document:doc2":{"parentId":"f1","name":"b.txt"}},"trash":["attachment:ar1"]}')`
  },
  {
    sql: `INSERT INTO local_document_states VALUES('t1','u1','doc2',1,'{"revisions":[["[\\"t1\\",\\"u1\\",\\"doc2\\"]",[[1,{"id":"doc2","version":1,"content":{"type":"Buffer","data":[104,105]},"digest":"d1","format":"text","sourceName":"a.txt"}]]]],"revisionTimes":[["[\\"t1\\",\\"u1\\",\\"doc2\\"]",[[1,"2026-11-01T08:00:00.000Z"]]]],"proposals":[],"receipts":[["[\\"t1\\",\\"u1\\",\\"doc2\\"]",[["k1",{"key":"k1","digest":"d1","response":{"version":1}}]]]]}',NULL)`
  },
  {
    sql: `INSERT INTO mcp_installed_bindings VALUES('mb1','t1','{"state":"retired","ownerLeaseUntil":null}')`
  },
  {
    sql: `INSERT INTO mcp_intents VALUES('mi1','ident1','rd','{"scope":"t1","state":"settled","sendAttempts":1,"round":1,"cancelRequested":false,"wireRequestIds":[],"updatedAt":"2026-11-01T08:00:00.000Z"}')`
  },
  {
    sql: `INSERT INTO global_tags VALUES('tg1',2,'{"id":"tg1","label":"视觉","iconKey":"","avatarUrl":"","badge":"B","colorTheme":"system","colorHex":"","type":"feature","description":"d","status":"active","sortOrder":3,"usageCount":0,"createdAt":"2026-11-01T08:00:00.000Z","updatedAt":"2026-11-01T08:00:00.000Z"}')`
  },
  {
    sql: `INSERT INTO tags_audit_log(tenant_id,actor_user_id,action,resource_id,payload,created_at) VALUES('t1','u1','tag.create','tg1','{}','2026-11-01T08:00:00.000Z')`
  },
  {
    sql: 'INSERT INTO standard_plugin_state(owner_key,owner,tenant_id,revision,state) VALUES(?,?,?,?,?)',
    params: [
      'local-owner:released-owner',
      JSON.stringify(releasedPluginOwner),
      't1',
      4,
      JSON.stringify(releasedPluginState)
    ]
  }
];

it('opens a personal database left by the previous release without losing data', async () => {
  const fresh = await mkdtemp(join(tmpdir(), 'keeco-upgrade-fresh-'));
  const released = await mkdtemp(join(tmpdir(), 'keeco-upgrade-released-'));
  roots.push(fresh, released);
  const steps = await bootRecording(fresh);

  // The previous release's steps are the same bytes as today's. Steps that
  // rewrite an existing owner's tables run at the upgrade, after its owner exists.
  await mkdir(join(released, 'data'), { recursive: true });
  await inspect(released, async (db) => {
    for (const step of steps)
      if (step.version <= (RELEASED[step.domain] ?? Infinity))
        await db.migrate(step.domain, step.version, step.statements).catch(() => undefined);
    const migrate = db.migrate.bind(db);
    vi.spyOn(db, 'migrate').mockImplementation(async (domain, version, statements, options) => {
      if (version <= (RELEASED[domain] ?? Infinity))
        await migrate(domain, version, statements, options);
    });
    await (
      await openSqliteLocalOwnerStore(db, {
        deviceName: 'Released',
        sessionTtlMs: 60_000,
        sealer: new SecretsAccessOutboundSealer(new SecretsAccess(hostKey))
      })
    ).ensure();
    for (const domain of Object.keys(RELEASED).filter((name) => RELEASED[name]! > 0))
      expect([
        domain,
        (await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [domain])).rows
      ]).toEqual([domain, [{ version: RELEASED[domain] }]]);
    await db.transaction(releasedRows);
  });

  const upgrade = await bootRecording(released);
  expect(
    upgrade.filter((step) => step.rebuild).map((step) => `${step.domain}@${step.version}`)
  ).toEqual(
    expect.arrayContaining([
      'identity@14',
      'platform-branding@3',
      'sync@3',
      'genui@3',
      'sessions@11'
    ])
  );

  await inspect(released, async (db) => {
    expect(await schemaVersions(db)).toEqual(await inspect(fresh, schemaVersions));
    expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
    const one = async (sql: string) => (await db.query(sql)).rows;
    expect(
      await one(
        "SELECT user_id, role_id FROM identity_tenant_role_assignments WHERE tenant_id='t1'"
      )
    ).toEqual([{ user_id: 'u1', role_id: 'r1' }]);
    expect(
      await one("SELECT allowed_endpoints FROM identity_service_accounts WHERE id='sa1'")
    ).toEqual([{ allowed_endpoints: '["e1"]' }]);
    const audit = await one("SELECT id FROM identity_audit_log WHERE resource_id='i0'");
    expect(audit).toHaveLength(1);
    expect(String(audit[0]!['id'])).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(
      await one("SELECT model_id, total_tokens, cost_decimal FROM usage_events WHERE id='ue1'")
    ).toEqual([{ model_id: 'm1', total_tokens: 7, cost_decimal: '1.500000000000' }]);
    expect(await one("SELECT state, reservation_id FROM model_video_jobs WHERE id='v1'")).toEqual([
      { state: 'succeeded', reservation_id: 'rv1' }
    ]);
    expect(await one("SELECT renderer_key FROM session_surfaces WHERE surface_id='s1'")).toEqual([
      { renderer_key: 'card' }
    ]);
    expect(
      await one("SELECT executed_at FROM surface_action_executions WHERE action_token='at1'")
    ).toEqual([{ executed_at: '2026-11-01T08:00:00.000Z' }]);
    expect(
      await one(
        "SELECT skill_id, created_at IS NOT NULL AS dated FROM skill_publication_revisions WHERE revision_digest='rd1'"
      )
    ).toEqual([{ skill_id: 'sk1', dated: 1 }]);
    expect(await one("SELECT expires_at FROM resource_budget_reservations WHERE id='b1'")).toEqual([
      { expires_at: '2027-11-01T08:00:00.000Z' }
    ]);
    expect(
      await one("SELECT company_name, revision FROM platform_branding_profiles WHERE host_id='h1'")
    ).toEqual([{ company_name: 'Released Co', revision: 3 }]);
    expect(
      await one(
        "SELECT count(*) AS n FROM branding_audit_log WHERE resource_id='h1' AND id IS NOT NULL"
      )
    ).toEqual([{ n: 1 }]);
    expect(
      await one("SELECT enabled, client_id FROM enterprise_auth_settings WHERE tenant_id='t1'")
    ).toEqual([{ enabled: 1, client_id: 'c1' }]);
    expect(await one("SELECT name, created_by FROM artifacts WHERE id='ar1'")).toEqual([
      { name: 'a.txt', created_by: 'u1' }
    ]);
    expect(
      await one("SELECT id, parent_id, name FROM file_directories WHERE tenant_id='t1'")
    ).toEqual([{ id: 'f1', parent_id: null, name: 'Plans' }]);
    expect(
      await one("SELECT source_id, parent_id, name FROM file_placements WHERE tenant_id='t1'")
    ).toEqual([{ source_id: 'doc2', parent_id: 'f1', name: 'b.txt' }]);
    expect(
      await one("SELECT source_kind, source_id FROM file_catalog_trash WHERE tenant_id='t1'")
    ).toEqual([{ source_kind: 'attachment', source_id: 'ar1' }]);
    expect(await one('SELECT transfer_id FROM artifact_handoff_staging')).toEqual([
      { transfer_id: 'x1' }
    ]);
    expect(await one("SELECT status FROM workflow_executions WHERE id='w1'")).toEqual([
      { status: 'succeeded' }
    ]);
    expect(await one("SELECT created_at, updated_at FROM sessions WHERE id='ss1'")).toEqual([
      { created_at: '2026-11-01T08:00:00.000Z', updated_at: '2026-11-01T08:00:00.001Z' }
    ]);
    expect(await one("SELECT linked_at FROM session_resource_links WHERE id='l1'")).toEqual([
      { linked_at: '2026-11-01T08:00:00.000Z' }
    ]);
    expect(await one('SELECT to_content_ref FROM artifact_validation_dependencies')).toEqual([
      { to_content_ref: 'c1' }
    ]);
    expect(
      await one("SELECT target_id, outcome FROM session_delivery_receipts WHERE manifest_id='m1'")
    ).toEqual([{ target_id: 'tg1', outcome: 'delivered' }]);
    expect(
      await one("SELECT target_id FROM session_delivery_claims WHERE manifest_id='m1'")
    ).toEqual([{ target_id: 'tg2' }]);
    expect(
      await one(
        "SELECT from_account_id, to_account_id FROM account_claim_plans WHERE plan_id='cp1'"
      )
    ).toEqual([{ from_account_id: 'acc1', to_account_id: 'acc2' }]);
    expect(await one("SELECT recorded_at FROM account_claim_receipts WHERE plan_id='cp1'")).toEqual(
      [{ recorded_at: '2026-11-01T08:00:00.000Z' }]
    );
    expect(
      await one(
        "SELECT (SELECT updated_at FROM sync_cursors) AS cursor, (SELECT expires_at FROM sync_tombstones) AS tombstone, (SELECT settled_at FROM sync_pending_ops) AS settled, (SELECT generation FROM sync_authorizations WHERE tenant_id='t1') AS generation"
      )
    ).toEqual([
      {
        cursor: '2026-11-01T08:00:00.000Z',
        tombstone: '2026-11-02T08:00:00.000Z',
        settled: '2026-11-01T08:00:00.000Z',
        generation: 4
      }
    ]);
    expect(
      await one("SELECT revision >= 3 AS kept FROM skill_owner_state WHERE tenant_id='t1'")
    ).toEqual([{ kept: 1 }]);
    expect(await one("SELECT state FROM skill_relational_sources WHERE tenant_id='t1'")).toEqual([
      { state: '{}' }
    ]);
    expect(
      await one(
        "SELECT revision, updated_at IS NOT NULL AS dated FROM document_collaboration_states WHERE document_id='doc1'"
      )
    ).toEqual([{ revision: 2, dated: 1 }]);
    expect(
      await one(
        "SELECT version, content, content_bytes, source_name, created_at FROM document_revisions WHERE document_id='doc2'"
      )
    ).toEqual([
      {
        version: 1,
        content: new Uint8Array([104, 105]),
        content_bytes: 2,
        source_name: 'a.txt',
        created_at: '2026-11-01T08:00:00.000Z'
      }
    ]);
    expect(
      await one("SELECT request_key, response FROM document_receipts WHERE document_id='doc2'")
    ).toEqual([{ request_key: 'k1', response: '{"version":1}' }]);
    expect(await one("SELECT state FROM mcp_installed_bindings WHERE id='mb1'")).toEqual([
      { state: 'retired' }
    ]);
    expect(await one("SELECT scope, state FROM mcp_intents WHERE id='mi1'")).toEqual([
      { scope: 't1', state: 'settled' }
    ]);
    expect(
      await one("SELECT label, badge, type, sort_order, i18n FROM global_tags WHERE id='tg1'")
    ).toEqual([
      {
        label: '"视觉"',
        badge: 'B',
        type: 'feature',
        sort_order: 3,
        i18n: '{"defaultLocale":"zh-CN","translations":{}}'
      }
    ]);
    expect(
      await one(
        "SELECT count(*) AS n FROM tags_audit_log WHERE resource_id='tg1' AND id IS NOT NULL"
      )
    ).toEqual([{ n: 1 }]);
    expect(
      await one(
        "SELECT scope_id, type, title, note, redacted, created_at FROM highlights WHERE id='hl1'"
      )
    ).toEqual([
      {
        scope_id: 'ss1',
        type: 'quote',
        title: '来源已不可用',
        note: null,
        redacted: 1,
        created_at: '2026-11-01T08:00:00.000Z'
      }
    ]);
    expect(
      await one("SELECT owner_key, revision FROM plugin_standard_tenants WHERE tenant_id='t1'")
    ).toEqual([{ owner_key: 'local-owner:released-owner', revision: 4 }]);
    expect(
      await one("SELECT package_key, status FROM plugin_packages WHERE tenant_id='t1'")
    ).toEqual([{ package_key: 'released-plugin', status: 'available' }]);
    expect(
      await one(
        "SELECT package_id, desired_state, observed_state, control_version FROM plugin_installations WHERE tenant_id='t1'"
      )
    ).toEqual([
      {
        package_id: 'pp1',
        desired_state: 'disabled',
        observed_state: 'installed_disabled',
        control_version: 2
      }
    ]);
    expect(
      await one("SELECT id, phase FROM plugin_standard_controls WHERE tenant_id='t1'")
    ).toEqual([{ id: 'pi1', phase: 'idle' }]);
    expect(
      await one("SELECT name FROM sqlite_master WHERE name LIKE 'standard_plugin_state%'")
    ).toEqual([]);

    // Peer trust triggers write the identity audit log the identity domain rebuilt.
    const owner = (await one('SELECT owner_id FROM host_owners'))[0]!['owner_id'];
    const device =
      (await one('SELECT id FROM identity_peer_devices'))[0]?.['id'] ??
      (
        await db.query(
          "INSERT INTO identity_peer_devices(id,owner_id,label,certificate,fingerprint,private_key_sealed,created_at) VALUES('pd1',?,'Desk','cert','fp','sealed','2026-12-01') RETURNING id",
          [owner!]
        )
      ).rows[0]!['id'];
    await db.query(
      "INSERT INTO identity_peer_invitations(id,device_id,secret_hash,expires_at,created_at) VALUES('pi1',?,'h','2026-12-02','2026-12-01')",
      [device!]
    );
    const invited = await one(
      "SELECT id FROM identity_audit_log WHERE resource_id='pi1' AND action='peer.invitation.create'"
    );
    expect(invited).toHaveLength(1);
    expect(invited[0]!['id']).not.toBeNull();
  });

  expect(await bootRecording(released)).toEqual([]);
}, 180_000);
