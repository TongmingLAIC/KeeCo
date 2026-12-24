import { decisionProvider } from './system-one-admission.js';
import type { PlatformRuntime } from './runtime.js';
import { personalDataOwnerId, type PersonalDataOwner } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import {
  RuntimePluginControlError,
  RuntimePluginControls,
  type RuntimePluginControlStore,
  type RuntimePluginManagementEntry,
  type RuntimePluginState
} from '@keeco/plugins/composition';
import type { SqliteDatabase } from '@keeco/storage';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';

/** Intent and audit only. Business data and Cordis resource ownership are not duplicated. */
export async function openRuntimePluginControls(
  db: { sqlite: SqliteDatabase } | { pool: Pool },
  scope: string
) {
  const schema = [
    'CREATE TABLE IF NOT EXISTS runtime_plugin_controls(scope_key TEXT NOT NULL,plugin_key TEXT NOT NULL,revision INTEGER NOT NULL,enabled INTEGER NOT NULL,phase TEXT NOT NULL,command_key TEXT,PRIMARY KEY(scope_key,plugin_key))',
    'CREATE TABLE IF NOT EXISTS runtime_plugin_control_events(id TEXT PRIMARY KEY,scope_key TEXT NOT NULL,plugin_key TEXT NOT NULL,revision INTEGER NOT NULL,account_id TEXT NOT NULL,enabled INTEGER NOT NULL,created_at TEXT NOT NULL,phase TEXT NOT NULL)'
  ];
  if ('sqlite' in db)
    await db.sqlite.migrate(
      'runtime-plugin-controls',
      1,
      schema.map((sql) => ({ sql }))
    );
  else for (const sql of schema) await db.pool.query(sql);
  if ('sqlite' in db)
    await db.sqlite.migrate('runtime-plugin-control-owner', 1, [
      {
        sql: 'ALTER TABLE runtime_plugin_control_events RENAME TO runtime_plugin_control_legacy_events'
      },
      {
        sql: 'CREATE TABLE runtime_plugin_control_events(id TEXT PRIMARY KEY,scope_key TEXT NOT NULL,plugin_key TEXT NOT NULL,revision INTEGER NOT NULL,account_id TEXT,enabled INTEGER NOT NULL,created_at TEXT NOT NULL,phase TEXT NOT NULL,owner_id TEXT REFERENCES host_owners(owner_id),CHECK((account_id IS NULL)!=(owner_id IS NULL)))'
      },
      {
        sql: 'INSERT INTO runtime_plugin_control_events(id,scope_key,plugin_key,revision,account_id,enabled,created_at,phase) SELECT * FROM runtime_plugin_control_legacy_events'
      }
    ]);
  const query = async (sql: string, values: (string | number)[]) =>
    'sqlite' in db
      ? (await db.sqlite.query(sql.replace(/\$\d+/g, '?'), values)).rows
      : ((await db.pool.query(sql, values)).rows as Record<string, unknown>[]);
  const read = async (key: string): Promise<RuntimePluginState> => {
    const lookup = async () =>
      (
        await query('SELECT * FROM runtime_plugin_controls WHERE scope_key=$1 AND plugin_key=$2', [
          scope,
          key
        ])
      )[0];
    let row = await lookup();
    if (!row) {
      await query(
        "INSERT INTO runtime_plugin_controls VALUES($1,$2,0,1,'idle',NULL) ON CONFLICT(scope_key,plugin_key) DO NOTHING",
        [scope, key]
      );
      row = (await lookup())!;
    }
    return {
      key,
      revision: Number(row['revision']),
      enabled: Number(row['enabled']) === 1,
      phase: row['phase'] as RuntimePluginState['phase'],
      commandKey: row['command_key'] == null ? null : String(row['command_key'])
    };
  };
  const store: RuntimePluginControlStore = {
    scopeKey: scope,
    read,
    async claim(key, expected, enabled, commandKey, subjectId) {
      const update =
        "UPDATE runtime_plugin_controls SET revision=revision+1,enabled=$1,phase='changing',command_key=$2 WHERE scope_key=$3 AND plugin_key=$4 AND revision=$5 RETURNING revision";
      const updateValues = [enabled ? 1 : 0, commandKey, scope, key, expected];
      const audit = `INSERT INTO runtime_plugin_control_events(id,scope_key,plugin_key,revision,${'sqlite' in db ? 'owner_id' : 'account_id'},enabled,created_at,phase) SELECT $1,$2,$3,$4,$5,$6,$7,'changing'`;
      const auditValues = [
        newEntityId(),
        scope,
        key,
        expected + 1,
        subjectId,
        enabled ? 1 : 0,
        new Date().toISOString()
      ];
      if ('sqlite' in db) {
        const result = await db.sqlite.transaction([
          { sql: update.replace(/\$\d+/g, '?'), params: updateValues },
          { sql: audit.replace(/\$\d+/g, '?') + ' WHERE changes()>0', params: auditValues }
        ]);
        if (!result[0]!.rows.length) throw new RuntimePluginControlError('conflict');
      } else {
        const client = await db.pool.connect();
        try {
          await client.query('BEGIN');
          if (!(await client.query(update, updateValues)).rows.length)
            throw new RuntimePluginControlError('conflict');
          await client.query(audit, auditValues);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      }
      return read(key);
    },
    async settle(key, revision, phase) {
      const rows = await query(
        'UPDATE runtime_plugin_controls SET phase=$1 WHERE scope_key=$2 AND plugin_key=$3 AND revision=$4 RETURNING revision',
        [phase, scope, key, revision]
      );
      if (!rows.length) throw new RuntimePluginControlError('conflict');
      await query(
        'UPDATE runtime_plugin_control_events SET phase=$1 WHERE scope_key=$2 AND plugin_key=$3 AND revision=$4',
        [phase, scope, key, revision]
      );
    }
  };
  return new RuntimePluginControls(store, decisionProvider ? [decisionProvider.key] : []);
}

export async function mountSystemOne(
  { harness, composition }: Pick<PlatformRuntime, 'harness' | 'composition'>,
  controls: RuntimePluginControls | null
) {
  if (!decisionProvider) return;
  const key = decisionProvider.key;
  if (controls)
    harness.useSystemOneGuard(async () => Boolean(await controls.authorizationSnapshot(key)));
  await composition.mount(decisionProvider.registration(harness, controls));
}

export function registerRuntimePluginManagement(
  app: FastifyInstance,
  options: {
    controls: RuntimePluginControls;
    entries(): readonly RuntimePluginManagementEntry[];
    scopeLabel: string;
    actor(request: FastifyRequest): PersonalDataOwner | null;
    authorize(request: FastifyRequest): Promise<boolean>;
  }
) {
  const command = z.strictObject({
    key: z.string().refine((key) => options.entries().some((entry) => entry.key === key)),
    enabled: z.boolean(),
    expectedRevision: z.number().int().nonnegative(),
    idempotencyKey: z.string().min(1).max(200)
  });
  app.get('/api/v1/runtime-plugins/controls', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    if (!options.actor(request))
      return reply.code(401).send({ error: { code: 'authentication_required' } });
    const canManage = await options.authorize(request);
    return {
      scope: options.scopeLabel,
      canManage,
      entries: await Promise.all(
        options.entries().map(async (entry) => ({
          ...entry,
          ...(await options.controls.view(entry.key))
        }))
      )
    };
  });
  app.post('/api/v1/runtime-plugins/controls', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const actor = options.actor(request);
    if (!actor) return reply.code(401).send({ error: { code: 'authentication_required' } });
    if (!(await options.authorize(request)))
      return reply.code(403).send({
        error: { code: 'plugin_management_denied', message: '当前身份没有此宿主的插件管理权限。' }
      });
    const body = command.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: { code: 'invalid_request' } });
    try {
      const state = await options.controls.change(
        body.data.key,
        body.data.expectedRevision,
        body.data.enabled,
        body.data.idempotencyKey,
        personalDataOwnerId(actor),
        () => options.authorize(request)
      );
      return state;
    } catch (error) {
      return reply
        .code(
          error instanceof RuntimePluginControlError
            ? error.code === 'denied'
              ? 403
              : error.code === 'conflict'
                ? 409
                : 503
            : 503
        )
        .send({
          error: { code: 'plugin_control_unsettled', message: '操作未确认，请刷新状态后重试。' }
        });
    }
  });
}
