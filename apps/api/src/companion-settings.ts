import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { SqliteDatabase } from '@keeco/storage';
import { isAccountReferenceIncludingLegacy, isEntityId } from '@keeco/ids';
import { z } from 'zod';
import {
  companionSettingsSchema,
  companionSettingsUpdateSchema,
  defaultCompanionSettings,
  type CompanionSettingsRecord,
  type CompanionSettingsUpdate
} from '@keeco/contracts';
import {
  CompanionSettingsError,
  CompanionSettingsService,
  type CompanionSettingsStore
} from '@keeco/h2h';

type Query = (sql: string, values: (string | number)[]) => Promise<Record<string, unknown>[]>;

/** Storage adapters for H2H's account configuration. No new identity or execution authority. */
export class PersistentCompanionSettings implements CompanionSettingsStore {
  constructor(
    private readonly query: Query,
    private readonly ownership: 'account' | 'local-owner' = 'account',
    private readonly policyChanged = "(settings::jsonb - 'notifications') IS DISTINCT FROM (?::jsonb - 'notifications')"
  ) {}

  static postgres(pool: Pool) {
    return new PersistentCompanionSettings(async (sql, values) => {
      let index = 0;
      return (
        await pool.query<Record<string, unknown>>(
          sql.replace(/\bsubject_id\b/g, 'account_id').replace(/\?/g, () => `$${++index}`),
          values
        )
      ).rows;
    });
  }

  static async sqlite(database: SqliteDatabase) {
    const recorded = await database.query(
      'SELECT version FROM keeco_schema_versions WHERE domain=?',
      ['companion-settings']
    );
    const version = Number(recorded.rows[0]?.['version'] ?? 0);
    if (version <= 1)
      await database.migrate('companion-settings', 1, [
        {
          sql: `CREATE TABLE companion_settings (
        account_id TEXT PRIMARY KEY REFERENCES identity_accounts(id),
        revision INTEGER NOT NULL CHECK(revision > 0),
        settings TEXT NOT NULL, updated_at TEXT NOT NULL
      );`
        }
      ]);
    await database.migrate('companion-settings', 2, [
      {
        sql: `CREATE TABLE companion_settings_v2 (
        account_id TEXT PRIMARY KEY REFERENCES identity_accounts(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL CHECK(revision > 0),
        settings TEXT NOT NULL, updated_at TEXT NOT NULL
      );`
      },
      {
        sql: 'INSERT INTO companion_settings_v2 SELECT account_id, revision, settings, updated_at FROM companion_settings'
      },
      { sql: 'DROP TABLE companion_settings' },
      { sql: 'ALTER TABLE companion_settings_v2 RENAME TO companion_settings' }
    ]);
    await database.migrate('companion-execution-policy', 1, [
      {
        sql: 'ALTER TABLE companion_settings ADD COLUMN execution_revision INTEGER NOT NULL DEFAULT 1'
      },
      { sql: 'UPDATE companion_settings SET execution_revision=revision' },
      {
        sql: `CREATE TRIGGER companion_execution_policy_changed AFTER UPDATE OF settings ON companion_settings
        WHEN CASE WHEN json_valid(OLD.settings) AND json_valid(NEW.settings)
          THEN json_remove(OLD.settings,'$.notifications') IS NOT json_remove(NEW.settings,'$.notifications') ELSE 1 END
        BEGIN UPDATE companion_settings SET execution_revision=OLD.execution_revision+1 WHERE account_id=NEW.account_id; END`
      }
    ]);
    await database.migrate('companion-owner-settings', 1, [
      {
        sql: 'SELECT s.account_id FROM companion_settings s LEFT JOIN host_owner_legacy_accounts m ON m.account_id=s.account_id WHERE m.owner_id IS NULL',
        expectRows: 0
      },
      {
        script: true,
        sql: `
        DROP TRIGGER companion_execution_policy_changed;
        CREATE TABLE host_companion_settings_next(owner_id TEXT PRIMARY KEY REFERENCES host_owners(owner_id), revision INTEGER NOT NULL CHECK(revision>0),settings TEXT NOT NULL,updated_at TEXT NOT NULL,execution_revision INTEGER NOT NULL DEFAULT 1);
        INSERT INTO host_companion_settings_next SELECT m.owner_id,s.revision,s.settings,s.updated_at,s.execution_revision FROM companion_settings s JOIN host_owner_legacy_accounts m ON m.account_id=s.account_id;
        DROP TABLE companion_settings;
        ALTER TABLE host_companion_settings_next RENAME TO companion_settings;
        CREATE TRIGGER companion_execution_policy_changed AFTER UPDATE OF settings ON companion_settings
          WHEN CASE WHEN json_valid(OLD.settings) AND json_valid(NEW.settings) THEN json_remove(OLD.settings,'$.notifications') IS NOT json_remove(NEW.settings,'$.notifications') ELSE 1 END
          BEGIN UPDATE companion_settings SET execution_revision=OLD.execution_revision+1 WHERE owner_id=NEW.owner_id; END;
      `
      }
    ]);
    return new PersistentCompanionSettings(
      async (sql, values) =>
        (await database.query(sql.replace(/\bsubject_id\b/g, 'owner_id'), values)).rows,
      'local-owner',
      "json_remove(settings,'$.notifications') IS NOT json_remove(?,'$.notifications')"
    );
  }

  private account(subjectId: string) {
    const valid =
      this.ownership === 'account'
        ? isAccountReferenceIncludingLegacy(subjectId)
        : isEntityId(subjectId);
    if (!valid) throw new CompanionSettingsError('authentication_required', 401);
  }

  private decode(subjectId: string, row: Record<string, unknown>): CompanionSettingsRecord {
    try {
      const revision = Number(row['revision']);
      const updatedAt = row['updated_at'];
      if (
        !Number.isSafeInteger(revision) ||
        revision <= 0 ||
        typeof updatedAt !== 'string' ||
        !Number.isFinite(Date.parse(updatedAt))
      )
        throw new Error('invalid metadata');
      return {
        ...(this.ownership === 'local-owner' ? { ownerId: subjectId } : { accountId: subjectId }),
        revision,
        executionRevision: Number(row['execution_revision'] ?? revision),
        updatedAt,
        settings: companionSettingsSchema.parse(JSON.parse(String(row['settings'])))
      };
    } catch {
      throw new CompanionSettingsError('companion_settings_corrupt', 500);
    }
  }

  async read(subjectId: string): Promise<CompanionSettingsRecord> {
    this.account(subjectId);
    const rows = await this.query(
      'SELECT revision,execution_revision,settings,updated_at FROM companion_settings WHERE subject_id=?',
      [subjectId]
    );
    return rows[0]
      ? this.decode(subjectId, rows[0])
      : {
          ...(this.ownership === 'local-owner' ? { ownerId: subjectId } : { accountId: subjectId }),
          revision: 0,
          updatedAt: null,
          settings: defaultCompanionSettings()
        };
  }

  async save(subjectId: string, body: CompanionSettingsUpdate): Promise<CompanionSettingsRecord> {
    this.account(subjectId);
    const input = companionSettingsUpdateSchema.parse(body);
    // Corrupt rows cannot be silently overwritten with a default policy.
    const current = await this.read(subjectId);
    if (current.revision !== input.expectedRevision)
      throw new CompanionSettingsError('companion_settings_conflict', 409);
    const revision = input.expectedRevision + 1;
    const updatedAt = new Date().toISOString();
    const settings = JSON.stringify(input.settings);
    const rows =
      input.expectedRevision === 0
        ? await this.query(
            `INSERT INTO companion_settings(subject_id,revision,settings,updated_at)
         VALUES(?,?,?,?) ON CONFLICT(subject_id) DO NOTHING RETURNING revision,execution_revision,settings,updated_at`,
            [subjectId, revision, settings, updatedAt]
          )
        : await this.query(
            `UPDATE companion_settings SET execution_revision=execution_revision+CASE WHEN ${this.policyChanged} THEN 1 ELSE 0 END, revision=?,settings=?,updated_at=?
         WHERE subject_id=? AND revision=? RETURNING revision,execution_revision,settings,updated_at`,
            [settings, revision, settings, updatedAt, subjectId, input.expectedRevision]
          );
    if (!rows[0]) throw new CompanionSettingsError('companion_settings_conflict', 409);
    return this.decode(subjectId, rows[0]);
  }
}

export function registerCompanionSettingsRoutes(
  app: FastifyInstance,
  options: {
    service: CompanionSettingsService;
    cloudGoalHosting?: boolean;
    subjectId(request: FastifyRequest): string | undefined | Promise<string | undefined>;
  }
) {
  const handle =
    (work: (subjectId: string, request: FastifyRequest) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: import('fastify').FastifyReply) => {
      reply.header('cache-control', 'private, no-store');
      try {
        const subjectId = await options.subjectId(request);
        // The authenticated adapter supplies the identity; the store validates
        // account compatibility separately from local-owner UUID v7 references.
        if (!subjectId) throw new CompanionSettingsError('authentication_required', 401);
        return {
          ...((await work(subjectId, request)) as object),
          cloudGoalHosting: options.cloudGoalHosting ?? false
        };
      } catch (error) {
        if (error instanceof z.ZodError)
          return reply
            .code(400)
            .send({ error: { code: 'invalid_request', message: '请检查 Kee 设置。' } });
        if (!(error instanceof CompanionSettingsError)) throw error;
        const messages: Record<string, string> = {
          authentication_required: '请先完成身份验证。',
          companion_settings_conflict: '设置已在其他位置修改，请重新读取后再保存。',
          companion_settings_corrupt: 'Kee 设置读取失败，原记录已保留。',
          companion_runtime_not_connected: '此宿主尚未接通 Kee 的任务执行，配置未启用。',
          companion_information_denied: '所选信息来源的授权已失效。',
          companion_information_required: '请选择获准的信息来源。',
          companion_model_unavailable: '所选模型当前不可用。',
          companion_observation_unavailable: '此宿主尚未接通持续感知。',
          companion_notification_unavailable: '所选通知方式当前不可用。',
          companion_skill_unavailable: '所选首页技能或版本当前不可用。'
        };
        return reply.code(error.status).send({
          error: {
            code: error.code,
            message: messages[error.code] ?? 'Kee 设置暂不可用。'
          }
        });
      }
    };
  app.get(
    '/api/v1/personal-companion/settings',
    handle((subjectId) => options.service.read(subjectId))
  );
  app.post(
    '/api/v1/personal-companion/settings',
    handle((subjectId, request) => options.service.save(subjectId, request.body))
  );
}

/** Shared P2 composition: manual native execution. Future sources remain unavailable until consumed. */
export function manualCompanionRuntime(options: {
  inAppNotifications?: boolean;
  systemNotifications?(): Promise<boolean>;
  notificationFailure?(subjectId: string): Promise<boolean>;
  available(subjectId: string): Promise<boolean>;
  model(
    subjectId: string,
    selection: import('@keeco/contracts').CompanionSettings['model']
  ): Promise<string | null>;
}): import('@keeco/h2h').CompanionRuntimePorts {
  return {
    ...options,
    information: async () => false,
    observation: async () => false,
    notifications: async () => [
      ...(options.inAppNotifications ? ['in-app' as const] : []),
      ...((await options.systemNotifications?.()) ? ['system' as const] : [])
    ],
    skill: async () => null
  };
}
