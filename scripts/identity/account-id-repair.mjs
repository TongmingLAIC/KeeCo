/** Reviewed, single-account ID repair. No account merge, credential reset or runtime bypass.
 * The operator must stop all writers, save a private pg_dump, then plan/apply.
 * Rehearse against a disposable database restored from that dump first.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import yaml from 'js-yaml';
import { isEntityId, newEntityId } from '@keeco/ids';

const qi = (s) => '"' + s.replaceAll('"', '""') + '"';
const hash = (s) => createHash('sha256').update(s).digest('hex');
// Reviewed references. Unknown occurrences fail closed; prose and old migration
// evidence are deliberately not rewritten. Keep this list reviewable.
export const rules = {
  account_capability_setting_events: { owner_id: true },
  account_capability_settings: { owner_id: true },
  billing_account_subjects: { account_id: true },
  capability_authorization_records: { owner_id: true },
  highlights: { scope_id: true },
  identity_account_credentials: { account_id: true },
  identity_account_memberships: { account_id: true },
  identity_account_sessions: { account_id: true },
  identity_accounts: { id: true },
  identity_audit_log: { actor_subject_id: true, resource_id: true },
  identity_device_authorization_requests: { approved_account_id: true },
  identity_login_devices: { account_id: true },
  identity_management_sessions: { account_id: true },
  identity_pairing_invitations: { account_id: true },
  interaction_leases: { controller_account_id: true },
  interaction_resources: { owner_account_id: true },
  login_events: { account_id: true },
  memory_commands: { scope_id: true },
  memory_records: { owner_account_id: true, scope_id: true },
  projects: { owner_account_id: true },
  session_aliases: { source_id: true },
  usage_events: { account_id: true },
  artifacts: { idempotency_key: 'interaction-key' },
  agent_calls: {
    input: [
      [
        'context',
        'pack',
        'references',
        'request',
        'principal',
        'accountAuthentication',
        'accountId'
      ]
    ]
  },
  agent_runs: {
    binding: [['principal', 'accountAuthentication', 'accountId']],
    input: [['principal', 'accountAuthentication', 'accountId']]
  },
  interaction_resource_events: { payload: [['holder', 'accountId']] },
  memory_versions: { data: [['scope', 'id']] },
  session_inputs: {
    authority_ceiling: [
      ['entryBinding', 'principal', 'accountAuthentication', 'accountId'],
      ['executionBinding', 'principal', 'accountAuthentication', 'accountId'],
      ['accountAuthentication', 'accountId']
    ]
  }
};
const historical = new Set([
  'agent_attempts.receipt',
  'agent_calls.input',
  'agent_calls.result',
  'identity_auth_cutovers.report'
]);
function replacement(column, rule) {
  const c = qi(column);
  if (rule === true) return `CASE WHEN ${c}=$1 THEN $2::text ELSE ${c} END`;
  if (rule === 'interaction-key')
    return `CASE WHEN starts_with(${c},'interaction:' || $1 || ':') THEN 'interaction:' || $2 || substr(${c},length('interaction:' || $1)+1) ELSE ${c} END`;
  return rule.reduce((expr, path) => {
    const literal = "'{" + path.join(',') + "}'";
    return `CASE WHEN ${c} #>> ${literal}=$1 THEN jsonb_set(${expr},${literal},to_jsonb($2::text),false) ELSE ${expr} END`;
  }, c);
}
async function catalog(db, schema) {
  const { rows: columns } = await db.query(
    `SELECT c.table_name,c.column_name,c.data_type FROM information_schema.columns c JOIN information_schema.tables t USING(table_schema,table_name) WHERE c.table_schema=$1 AND t.table_type='BASE TABLE' ORDER BY 1,2`,
    [schema]
  );
  const { rows: constraints } = await db.query(
    `SELECT c.relname AS table_name,n.nspname AS child_schema,p.relname AS parent_table,pn.nspname AS parent_schema,k.conname,k.condeferrable,k.condeferred,pg_get_constraintdef(k.oid) AS definition FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_class p ON p.oid=k.confrelid JOIN pg_namespace pn ON pn.oid=p.relnamespace WHERE k.contype='f' AND (n.nspname=$1 OR pn.nspname=$1) ORDER BY 2,1,5`,
    [schema]
  );
  const { rows: triggers } = await db.query(
    `SELECT c.relname,t.tgname,t.tgenabled,pg_get_triggerdef(t.oid) AS definition FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND NOT t.tgisinternal ORDER BY 1,2`,
    [schema]
  );
  if (constraints.some((c) => c.child_schema !== schema || c.parent_schema !== schema))
    throw Error('Cross-schema foreign key requires separate review');
  return { columns, constraints, triggers };
}
async function inventory(db, schema, oldId, newId, cat) {
  const hits = [];
  const residual = [];
  for (const c of cat.columns.filter((c) =>
    ['text', 'character varying', 'json', 'jsonb', 'ARRAY'].includes(c.data_type)
  )) {
    const table = `${qi(schema)}.${qi(c.table_name)}`,
      col = qi(c.column_name);
    const r = (
      await db.query(`SELECT count(*)::int n FROM ${table} WHERE strpos(${col}::text,$1)>0`, [
        oldId
      ])
    ).rows[0];
    if (!r.n) continue;
    const key = `${c.table_name}.${c.column_name}`,
      rule = rules[c.table_name]?.[c.column_name];
    if (!rule && !historical.has(key)) throw Error(`Unreviewed account reference: ${key}`);
    const expr = rule ? replacement(c.column_name, rule) : col;
    const params = rule ? [oldId, newId] : [oldId];
    const after = (
      await db.query(
        `SELECT count(*)::int n FROM ${table} WHERE strpos((${expr})::text,$1)>0`,
        params
      )
    ).rows[0].n;
    if (after && !historical.has(key)) throw Error(`Unreviewed embedded account reference: ${key}`);
    hits.push({ table: c.table_name, column: c.column_name, rows: r.n });
    if (after)
      residual.push({
        table: c.table_name,
        column: c.column_name,
        rows: after,
        reason: 'historical prose or migration evidence'
      });
  }
  return { hits, residual };
}
async function snapshot(db, schema, cat, oldId, newId, transform) {
  const result = {};
  for (const table of [...new Set(cat.columns.map((c) => c.table_name))]) {
    const assignments = Object.entries(rules[table] ?? {}).filter(([col]) =>
      cat.columns.some((c) => c.table_name === table && c.column_name === col)
    );
    const extras =
      transform && assignments.length
        ? assignments.map(([col, r]) => `'${col}',${replacement(col, r)}`).join(',')
        : '';
    const expression = `to_jsonb(t)${extras ? ` || jsonb_build_object(${extras})` : ''}`;
    const { rows } = await db.query(
      `SELECT (${expression})::text AS value FROM ${qi(schema)}.${qi(table)} t`,
      extras ? [oldId, newId] : []
    );
    result[table] = {
      rows: rows.length,
      sha256: hash(
        rows
          .map((r) => hash(r.value))
          .sort()
          .join('\n')
      )
    };
  }
  return result;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export async function planRepair(db, schema, oldId, newId = newEntityId()) {
  if (isEntityId(oldId) || !/^acct:[A-Za-z0-9_-]{1,200}$/.test(oldId) || !isEntityId(newId))
    throw Error('Only legacy-to-UUID-v7 repair is supported');
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await db.query(`SET LOCAL search_path TO ${qi(schema)},public`);
    const cat = await catalog(db, schema);
    const rows = (
      await db.query(
        'SELECT id,status,authentication_mode,owner_user_id FROM identity_accounts WHERE id=ANY($1::text[])',
        [[oldId, newId]]
      )
    ).rows;
    if (
      rows.length !== 1 ||
      rows[0].id !== oldId ||
      rows[0].status !== 'active' ||
      rows[0].authentication_mode !== 'account'
    )
      throw Error('Source missing, inactive, or destination already exists');
    const plan = {
      format: 'keeco-account-id-repair/1',
      database: (await db.query('SELECT current_database() AS name')).rows[0].name,
      schema,
      oldId,
      newId,
      account: rows[0],
      catalog: cat,
      ...(await inventory(db, schema, oldId, newId, cat)),
      before: await snapshot(db, schema, cat, oldId, newId, false),
      expected: await snapshot(db, schema, cat, oldId, newId, true)
    };
    await db.query('COMMIT');
    return { ...plan, digest: hash(JSON.stringify(plan)) };
  } finally {
    await db.query('ROLLBACK').catch(() => {});
  }
}
export async function applyRepair(db, plan, { rollback = false, failBeforeCommit = false } = {}) {
  const { digest, ...body } = plan;
  if (hash(JSON.stringify(body)) !== digest || !isEntityId(plan.newId))
    throw Error('Plan digest invalid');
  const { schema } = plan;
  const from = rollback ? plan.newId : plan.oldId,
    to = rollback ? plan.oldId : plan.newId;
  await db.query('BEGIN');
  try {
    await db.query("SET LOCAL lock_timeout='10s'");
    await db.query(`SET LOCAL search_path TO ${qi(schema)},public`);
    if ((await db.query('SELECT current_database() AS name')).rows[0].name !== plan.database)
      throw Error('Plan database mismatch');
    const acquired = (
      await db.query(
        "SELECT pg_try_advisory_xact_lock(hashtext('keeco:runtime-admission'),hashtext($1)) AS ok",
        [schema]
      )
    ).rows[0].ok;
    if (!acquired) throw Error('Stop runtime writers before applying repair');
    await db.query(
      `LOCK TABLE ${[...new Set(plan.catalog.columns.map((c) => c.table_name))].map((t) => `${qi(schema)}.${qi(t)}`).join(',')} IN ACCESS EXCLUSIVE MODE`
    );
    if (!same(await catalog(db, schema), plan.catalog)) throw Error('Schema changed since plan');
    const state = await snapshot(db, schema, plan.catalog, from, to, false);
    const before = rollback ? plan.expected : plan.before,
      expected = rollback ? plan.before : plan.expected;
    if (same(state, expected)) {
      await db.query('ROLLBACK');
      return { alreadyApplied: true, digest };
    }
    if (!same(state, before)) throw Error('Rows changed since plan; inspect a fresh plan');
    // Deferral keeps every FK enforced at the end of the same transaction.
    // Include the credentials PK referenced by account_sessions.
    const fks = plan.catalog.constraints.filter((c) =>
      ['identity_accounts', 'identity_account_credentials'].includes(c.parent_table)
    );
    for (const c of fks)
      await db.query(
        `ALTER TABLE ${qi(schema)}.${qi(c.table_name)} ALTER CONSTRAINT ${qi(c.conname)} DEFERRABLE INITIALLY DEFERRED`
      );
    await db.query('SET CONSTRAINTS ALL DEFERRED');
    await db.query('ALTER TABLE identity_accounts DISABLE TRIGGER preserve_account_identity');
    for (const [table, columns] of Object.entries(rules)) {
      if (!plan.catalog.columns.some((c) => c.table_name === table)) continue;
      const assignments = Object.entries(columns).filter(([col]) =>
        plan.catalog.columns.some((c) => c.table_name === table && c.column_name === col)
      );
      const set = assignments.map(([col, r]) => `${qi(col)}=${replacement(col, r)}`).join(',');
      const changed = assignments
        .map(([col, r]) => `${qi(col)} IS DISTINCT FROM (${replacement(col, r)})`)
        .join(' OR ');
      await db.query(`UPDATE ${qi(schema)}.${qi(table)} SET ${set} WHERE ${changed}`, [from, to]);
    }
    await db.query('SET CONSTRAINTS ALL IMMEDIATE');
    await db.query('ALTER TABLE identity_accounts ENABLE TRIGGER preserve_account_identity');
    for (const c of fks)
      await db.query(
        `ALTER TABLE ${qi(schema)}.${qi(c.table_name)} ALTER CONSTRAINT ${qi(c.conname)} ${c.condeferrable ? 'DEFERRABLE' : 'NOT DEFERRABLE'} INITIALLY ${c.condeferred ? 'DEFERRED' : 'IMMEDIATE'}`
      );
    if (!same(await catalog(db, schema), plan.catalog))
      throw Error('Constraint or trigger restoration mismatch');
    const after = await snapshot(db, schema, plan.catalog, from, to, false);
    if (!same(after, expected)) throw Error('Full-schema data preservation check failed');
    if (failBeforeCommit) throw Error('Injected failure before commit');
    await db.query('COMMIT');
    return {
      applied: !rollback,
      rolledBack: rollback,
      digest,
      from,
      to,
      verifiedTables: Object.keys(after).length,
      references: plan.hits,
      preservedHistorical: plan.residual
    };
  } finally {
    await db.query('ROLLBACK').catch(() => {});
  }
}
async function main() {
  const [mode, configPath, schema, oldId, planPath, databaseOverride] = process.argv.slice(2);
  if (!['plan', 'apply', 'rollback', 'fail'].includes(mode) || !planPath)
    throw Error(
      'Usage: plan|apply|rollback|fail CONFIG SCHEMA OLD_ID PRIVATE_PLAN [REHEARSAL_DATABASE]'
    );
  const config = yaml.load(await readFile(configPath, 'utf8'));
  const url = new URL(config.database.connectionString);
  if (databaseOverride) {
    if (!/^keeco_account_id_rehearsal_\d{8}$/.test(databaseOverride))
      throw Error('Only disposable rehearsal override allowed');
    url.pathname = '/' + databaseOverride;
  }
  const db = new pg.Client({
    connectionString: url.toString(),
    application_name: 'keeco-account-id-repair'
  });
  await db.connect();
  try {
    if (mode === 'plan') {
      const plan = await planRepair(db, schema, oldId);
      await writeFile(planPath, JSON.stringify(plan, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      console.log(
        JSON.stringify({
          planned: true,
          oldId,
          newId: plan.newId,
          digest: plan.digest,
          tables: Object.keys(plan.before).length
        })
      );
    } else {
      const plan = JSON.parse(await readFile(planPath, 'utf8'));
      if (plan.oldId !== oldId || plan.schema !== schema) throw Error('Plan target mismatch');
      console.log(
        JSON.stringify(
          await applyRepair(db, plan, {
            rollback: mode === 'rollback',
            failBeforeCommit: mode === 'fail'
          })
        )
      );
    }
  } finally {
    await db.end();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(
      JSON.stringify({ error: e.code ?? e.message, table: e.table, constraint: e.constraint })
    );
    process.exitCode = 1;
  });
