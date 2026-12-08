import { sqliteEngine, type SqliteDriverPort } from '@keeco/storage/driver';
import { SqlInteractionStore } from './sql-store.js';
type SqliteDatabase = Pick<
  SqliteDriverPort,
  'query' | 'transaction' | 'transact' | 'migrate' | 'coordinate'
>;

async function migrateOwnerState(db: SqliteDatabase): Promise<void> {
  await db.migrate('interaction-local-owner', 1, [
    { sql: 'CREATE TABLE interaction_owner_legacy_state AS SELECT * FROM interaction_state' },
    {
      sql: 'CREATE TABLE interaction_owner_migration(id INTEGER PRIMARY KEY CHECK(id=1),owner_id TEXT NOT NULL REFERENCES host_owners(owner_id))'
    }
  ]);
  await db.coordinate('interaction-state', async () => {
    const owner = (await db.query('SELECT owner_id FROM host_owners WHERE singleton=1')).rows[0];
    if (!owner) throw new Error('interaction_local_owner_required');
    const done = (await db.query('SELECT owner_id FROM interaction_owner_migration WHERE id=1'))
      .rows[0];
    if (done) {
      if (done.owner_id !== owner.owner_id) throw new Error('interaction_owner_changed');
      return;
    }
    const aliases = new Map(
      (await db.query('SELECT account_id,owner_id FROM host_owner_legacy_accounts')).rows.map(
        (row) => [String(row.account_id), String(row.owner_id)]
      )
    );
    const row = (await db.query('SELECT revision,state FROM interaction_state WHERE id=1')).rows[0];
    let migrated: string | undefined;
    if (row) {
      const state = JSON.parse(String(row.state)) as Record<string, unknown>;
      if (state.schemaVersion !== undefined) throw new Error('interaction_legacy_version_invalid');
      const convert = (record: Record<string, unknown>, from: string, to: string) => {
        const value = record[from];
        if (typeof value !== 'string' || to in record || aliases.get(value) !== owner.owner_id)
          throw new Error('interaction_owner_unmapped');
        record[to] = owner.owner_id;
        delete record[from];
      };
      for (const name of ['resources', 'annotations', 'deliveries', 'sessionLinks', 'leases']) {
        const rows = state[name];
        if (!Array.isArray(rows)) throw new Error('interaction_legacy_state_invalid');
        for (const pair of rows) {
          if (!Array.isArray(pair) || pair.length !== 2 || !pair[1] || typeof pair[1] !== 'object')
            throw new Error('interaction_legacy_state_invalid');
          const record = pair[1] as Record<string, unknown>;
          if (name !== 'leases') convert(record, 'ownerAccountId', 'ownerSubjectId');
          else {
            const holder = record.holder as Record<string, unknown> | undefined;
            if (holder?.kind === 'controller') convert(holder, 'accountId', 'subjectId');
          }
        }
      }
      // Events and operation receipts remain original historical evidence.
      state.schemaVersion = 2;
      migrated = JSON.stringify(state);
    }
    await db.transaction([
      ...(row && migrated
        ? [
            {
              sql: 'UPDATE interaction_state SET state=?,revision=revision+1 WHERE id=1 AND revision=? RETURNING id',
              params: [migrated, Number(row.revision)],
              expectRows: 1
            }
          ]
        : []),
      {
        sql: 'INSERT INTO interaction_owner_migration VALUES(1,?)',
        params: [String(owner.owner_id)]
      }
    ]);
  });
}

const TABLES = [
  `CREATE TABLE interaction_resources(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,workspace_id TEXT NOT NULL,owner_account_id TEXT NOT NULL,node_id TEXT NOT NULL,kind TEXT NOT NULL,exclusivity_key TEXT,launch_spec TEXT NOT NULL CHECK(json_valid(launch_spec)),attach_endpoint_id TEXT,status TEXT NOT NULL,status_reason TEXT,fence INTEGER NOT NULL,quiescent_pending INTEGER NOT NULL,version INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL)`,
  'CREATE INDEX interaction_resources_owner_idx ON interaction_resources(owner_account_id,kind,status)',
  'CREATE INDEX interaction_resources_exclusivity_idx ON interaction_resources(exclusivity_key) WHERE exclusivity_key IS NOT NULL',
  'CREATE INDEX interaction_resources_attach_endpoint_idx ON interaction_resources(attach_endpoint_id)',
  'CREATE INDEX interaction_resources_status_idx ON interaction_resources(status,created_at)',
  'CREATE TABLE interaction_activations(id TEXT PRIMARY KEY,resource_id TEXT NOT NULL,generation INTEGER NOT NULL,host_launch_generation INTEGER NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,closed_at TEXT,UNIQUE(resource_id,generation))',
  "CREATE UNIQUE INDEX interaction_activations_one_current ON interaction_activations(resource_id) WHERE status IN ('starting','ready','active','draining')",
  'CREATE TABLE interaction_leases(id TEXT PRIMARY KEY,resource_id TEXT NOT NULL,activation_id TEXT NOT NULL,holder_kind TEXT NOT NULL,holder_run_id TEXT,controller_account_id TEXT,mode TEXT NOT NULL,fence INTEGER NOT NULL,deadline_at TEXT NOT NULL,status TEXT NOT NULL,revoked_reason TEXT,created_at TEXT NOT NULL,released_at TEXT,revoked_at TEXT,call_scoped INTEGER NOT NULL,interrupted_lease_id TEXT)',
  'CREATE INDEX interaction_leases_resource_idx ON interaction_leases(resource_id,status)',
  'CREATE INDEX interaction_leases_activation_idx ON interaction_leases(activation_id,status)',
  'CREATE INDEX interaction_leases_deadline_idx ON interaction_leases(status,deadline_at)',
  `CREATE TABLE interaction_operation_bindings(id TEXT PRIMARY KEY,authority_domain TEXT NOT NULL,node_id TEXT NOT NULL,invocation_id TEXT NOT NULL,run_id TEXT NOT NULL,resource_id TEXT NOT NULL,lease_id TEXT NOT NULL,fence INTEGER NOT NULL,args_digest TEXT NOT NULL,kind TEXT NOT NULL,state TEXT NOT NULL,state_reason TEXT,queue_seq INTEGER NOT NULL DEFAULT 0,deadline_at TEXT NOT NULL,enqueued_at TEXT NOT NULL,dispatched_at TEXT,executing_at TEXT,settled_at TEXT,receipt TEXT CHECK(receipt IS NULL OR json_valid(receipt)),UNIQUE(authority_domain,node_id,invocation_id))`,
  // Rows are never deleted, so the rowid is the insertion order the queue dispatches in.
  'CREATE TRIGGER interaction_operation_queue_seq AFTER INSERT ON interaction_operation_bindings BEGIN UPDATE interaction_operation_bindings SET queue_seq=NEW.rowid WHERE rowid=NEW.rowid; END',
  'CREATE INDEX interaction_operation_bindings_queue_idx ON interaction_operation_bindings(resource_id,state,queue_seq)',
  'CREATE INDEX interaction_operation_bindings_lease_idx ON interaction_operation_bindings(lease_id,state)',
  'CREATE TABLE interaction_cancel_tombstones(id TEXT PRIMARY KEY,operation_id TEXT,resource_id TEXT,lease_id TEXT,resource_fence INTEGER NOT NULL,reason TEXT NOT NULL,created_at TEXT NOT NULL)',
  'CREATE INDEX interaction_tombstones_resource_idx ON interaction_cancel_tombstones(resource_id,created_at)',
  'CREATE INDEX interaction_tombstones_lease_idx ON interaction_cancel_tombstones(lease_id,created_at)',
  'CREATE INDEX interaction_tombstones_operation_idx ON interaction_cancel_tombstones(operation_id)',
  'CREATE TABLE interaction_resource_events(resource_id TEXT NOT NULL,seq INTEGER NOT NULL,type TEXT NOT NULL,payload TEXT NOT NULL CHECK(json_valid(payload)),occurred_at TEXT NOT NULL,PRIMARY KEY(resource_id,seq))',
  'CREATE TABLE interaction_target_annotations(id TEXT PRIMARY KEY,resource_id TEXT NOT NULL,owner_account_id TEXT NOT NULL,target_ref TEXT NOT NULL,observation_id TEXT NOT NULL,revision INTEGER NOT NULL,transform_revision INTEGER,note TEXT NOT NULL,created_at TEXT NOT NULL)',
  'CREATE INDEX interaction_target_annotations_owner_idx ON interaction_target_annotations(owner_account_id,created_at)',
  'CREATE TABLE interaction_deliveries(id TEXT PRIMARY KEY,call_id TEXT NOT NULL,resource_id TEXT NOT NULL,owner_account_id TEXT NOT NULL,attachment_id TEXT NOT NULL,filename TEXT NOT NULL,byte_size INTEGER NOT NULL,created_at TEXT NOT NULL,UNIQUE(call_id,attachment_id))',
  'CREATE INDEX interaction_deliveries_owner_idx ON interaction_deliveries(owner_account_id,created_at)',
  'CREATE TABLE interaction_session_resources(session_id TEXT NOT NULL,resource_id TEXT NOT NULL,owner_account_id TEXT NOT NULL,associated_at TEXT NOT NULL,UNIQUE(session_id,resource_id))',
  'CREATE INDEX interaction_session_resources_owner_idx ON interaction_session_resources(owner_account_id,session_id,associated_at)'
];

// The owner-migrated snapshot becomes rows in the same step; the snapshot
// itself stays in interaction_state as the recovery copy.
const SNAPSHOT_ROWS = [
  `INSERT INTO interaction_resources(id,tenant_id,workspace_id,owner_account_id,node_id,kind,exclusivity_key,launch_spec,attach_endpoint_id,status,status_reason,fence,quiescent_pending,version,created_at,updated_at)
   SELECT json_extract(r.value,'$[1].id'),json_extract(r.value,'$[1].scope.tenantId'),json_extract(r.value,'$[1].scope.workspaceId'),json_extract(r.value,'$[1].ownerSubjectId'),json_extract(r.value,'$[1].nodeId'),json_extract(r.value,'$[1].kind'),json_extract(r.value,'$[1].exclusivityKey'),json_extract(r.value,'$[1].launchSpec'),json_extract(r.value,'$[1].launchSpec.attachEndpointId'),json_extract(r.value,'$[1].status'),json_extract(r.value,'$[1].statusReason'),CAST(json_extract(r.value,'$[1].fence') AS INTEGER),json_extract(r.value,'$[1].quiescentPending'),json_extract(r.value,'$[1].version'),json_extract(r.value,'$[1].createdAt'),json_extract(r.value,'$[1].updatedAt')
   FROM interaction_state s,json_each(s.state,'$.resources') r`,
  `INSERT INTO interaction_activations(id,resource_id,generation,host_launch_generation,status,created_at,closed_at)
   SELECT json_extract(a.value,'$[1].id'),json_extract(a.value,'$[1].resourceId'),json_extract(a.value,'$[1].generation'),COALESCE(json_extract(a.value,'$[1].hostLaunchGeneration'),1),json_extract(a.value,'$[1].status'),json_extract(a.value,'$[1].createdAt'),json_extract(a.value,'$[1].closedAt')
   FROM interaction_state s,json_each(s.state,'$.activations') a`,
  `INSERT INTO interaction_leases(id,resource_id,activation_id,holder_kind,holder_run_id,controller_account_id,mode,fence,deadline_at,status,revoked_reason,created_at,released_at,revoked_at,call_scoped,interrupted_lease_id)
   SELECT json_extract(l.value,'$[1].id'),json_extract(l.value,'$[1].resourceId'),json_extract(l.value,'$[1].activationId'),json_extract(l.value,'$[1].holder.kind'),json_extract(l.value,'$[1].holder.runId'),json_extract(l.value,'$[1].holder.subjectId'),json_extract(l.value,'$[1].mode'),CAST(json_extract(l.value,'$[1].fence') AS INTEGER),json_extract(l.value,'$[1].deadlineAt'),json_extract(l.value,'$[1].status'),json_extract(l.value,'$[1].revokedReason'),json_extract(l.value,'$[1].createdAt'),json_extract(l.value,'$[1].releasedAt'),json_extract(l.value,'$[1].revokedAt'),COALESCE(json_extract(l.value,'$[1].callScoped'),0),json_extract(l.value,'$[1].interruptedLeaseId')
   FROM interaction_state s,json_each(s.state,'$.leases') l`,
  `INSERT INTO interaction_operation_bindings(id,authority_domain,node_id,invocation_id,run_id,resource_id,lease_id,fence,args_digest,kind,state,state_reason,deadline_at,enqueued_at,dispatched_at,executing_at,settled_at,receipt)
   SELECT json_extract(o.value,'$[1].id'),json_extract(o.value,'$[1].authorityDomain'),json_extract(o.value,'$[1].nodeId'),json_extract(o.value,'$[1].invocationId'),json_extract(o.value,'$[1].runId'),json_extract(o.value,'$[1].resourceId'),json_extract(o.value,'$[1].leaseId'),CAST(json_extract(o.value,'$[1].fence') AS INTEGER),json_extract(o.value,'$[1].argsDigest'),json_extract(o.value,'$[1].kind'),json_extract(o.value,'$[1].state'),json_extract(o.value,'$[1].stateReason'),json_extract(o.value,'$[1].deadlineAt'),json_extract(o.value,'$[1].enqueuedAt'),json_extract(o.value,'$[1].dispatchedAt'),json_extract(o.value,'$[1].executingAt'),json_extract(o.value,'$[1].settledAt'),
     CASE json_type(o.value,'$[1].receipt') WHEN 'object' THEN json_extract(o.value,'$[1].receipt') WHEN 'array' THEN json_extract(o.value,'$[1].receipt') WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' WHEN 'null' THEN NULL ELSE json_quote(json_extract(o.value,'$[1].receipt')) END
   FROM interaction_state s,json_each(s.state,'$.operations') o
   ORDER BY json_extract(o.value,'$[1].enqueuedAt'),json_extract(o.value,'$[1].id')`,
  `INSERT INTO interaction_cancel_tombstones(id,operation_id,resource_id,lease_id,resource_fence,reason,created_at)
   SELECT json_extract(t.value,'$.id'),json_extract(t.value,'$.operationId'),json_extract(t.value,'$.resourceId'),json_extract(t.value,'$.leaseId'),CAST(json_extract(t.value,'$.resourceFence') AS INTEGER),json_extract(t.value,'$.reason'),json_extract(t.value,'$.createdAt')
   FROM interaction_state s,json_each(s.state,'$.tombstones') t`,
  `INSERT INTO interaction_resource_events(resource_id,seq,type,payload,occurred_at)
   SELECT json_extract(v.value,'$.resourceId'),json_extract(v.value,'$.seq'),json_extract(v.value,'$.type'),json_extract(v.value,'$.payload'),json_extract(v.value,'$.occurredAt')
   FROM interaction_state s,json_each(s.state,'$.events') e,json_each(e.value,'$[1]') v`,
  `INSERT INTO interaction_target_annotations(id,resource_id,owner_account_id,target_ref,observation_id,revision,transform_revision,note,created_at)
   SELECT json_extract(n.value,'$[1].id'),json_extract(n.value,'$[1].resourceId'),json_extract(n.value,'$[1].ownerSubjectId'),json_extract(n.value,'$[1].targetRef'),json_extract(n.value,'$[1].observationId'),json_extract(n.value,'$[1].revision'),json_extract(n.value,'$[1].transformRevision'),json_extract(n.value,'$[1].note'),json_extract(n.value,'$[1].createdAt')
   FROM interaction_state s,json_each(s.state,'$.annotations') n`,
  // A replayed delivery kept a new id per replay; the latest one per (call, attachment) wins.
  `INSERT INTO interaction_deliveries(id,call_id,resource_id,owner_account_id,attachment_id,filename,byte_size,created_at)
   SELECT json_extract(d.value,'$[1].id'),json_extract(d.value,'$[1].callId'),json_extract(d.value,'$[1].resourceId'),json_extract(d.value,'$[1].ownerSubjectId'),json_extract(d.value,'$[1].attachmentId'),json_extract(d.value,'$[1].filename'),json_extract(d.value,'$[1].byteSize'),json_extract(d.value,'$[1].createdAt')
   FROM interaction_state s,json_each(s.state,'$.deliveries') d WHERE true
   ORDER BY json_extract(d.value,'$[1].createdAt'),json_extract(d.value,'$[1].id')
   ON CONFLICT(call_id,attachment_id) DO UPDATE SET filename=excluded.filename,byte_size=excluded.byte_size,created_at=excluded.created_at`,
  `INSERT INTO interaction_session_resources(session_id,resource_id,owner_account_id,associated_at)
   SELECT json_extract(k.value,'$[1].sessionId'),json_extract(k.value,'$[1].resourceId'),json_extract(k.value,'$[1].ownerSubjectId'),json_extract(k.value,'$[1].associatedAt')
   FROM interaction_state s,json_each(s.state,'$.sessionLinks') k WHERE true
   ON CONFLICT(session_id,resource_id) DO NOTHING`
];

/**
 * The SQLite host's interaction ledger. A SQLite transaction holds the whole
 * database, so the local host's adapters that share one owner serialize in it.
 */
export async function openSqliteInteractionStore(db: SqliteDatabase): Promise<SqlInteractionStore> {
  await db.migrate('interaction', 1, [
    {
      sql: 'CREATE TABLE interaction_state(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL,state TEXT NOT NULL CHECK(json_valid(state)))'
    }
  ]);
  await migrateOwnerState(db);
  await db.migrate(
    'interaction-tables',
    1,
    [...TABLES, ...SNAPSHOT_ROWS].map((sql) => ({ sql }))
  );
  return new SqlInteractionStore(sqliteEngine(db));
}
