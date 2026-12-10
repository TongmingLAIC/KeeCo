import { automationQuietHoursSchema } from '@keeco/automation/contracts';
import type { AutomationRunSettled } from '@keeco/automation';
import { createHash } from 'node:crypto';
import type { Plugin } from '@keeco/cordis';
import {
  AutomationAdmissionRefused,
  type AutomationActor,
  type AutomationWork
} from '@keeco/automation';
import {
  lowestTrust,
  recordTrust,
  type AutomationSignalReader,
  type ContentTrust,
  type OwnerSignalSource
} from '@keeco/contracts';
import { highlightAutomationSignals } from '@keeco/highlights';
import { agendaAutomationSignals } from '@keeco/plugins/agenda/automation-signals';
import { sessionAutomationSignals } from '@keeco/plugins/sessions';
import { todoAutomationSignals } from '@keeco/plugins/todos/automation-signals';
import type { Pool } from 'pg';
import type { SqliteDatabase } from '@keeco/storage';

interface ResidentAgentOwner extends AutomationActor {
  ownerId: string;
}

export function pgAutomationSignalReader(pool: Pool): AutomationSignalReader {
  return async (sql, params) => (await pool.query(sql, params)).rows;
}

export function sqliteAutomationSignalReader(db: SqliteDatabase): AutomationSignalReader {
  return async (sql, params) => {
    const bound: string[] = [];
    const rewritten = sql.replaceAll(/\$(\d+)/g, (_, index) => {
      bound.push(params[Number(index) - 1]!);
      return '?';
    });
    return (await db.query(rewritten, bound)).rows;
  };
}

/** The account owner and its current membership must both be active. */
export async function pgAutomationOwner(
  pool: Pool,
  tenantId: string,
  userId: string
): Promise<ResidentAgentOwner | null> {
  const rows = (
    await pool.query<{ id: string }>(
      `SELECT a.id FROM identity_accounts a
    JOIN identity_account_memberships m ON m.account_id=a.id AND m.user_id=a.owner_user_id
      AND m.tenant_id=$1 AND m.status='linked'
    JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
    JOIN identity_tenants t ON t.id=m.tenant_id AND t.status='active'
    WHERE u.id=$2 AND a.status='active' AND a.authentication_mode='account'`,
      [tenantId, userId]
    )
  ).rows;
  return rows.length === 1 ? { tenantId, userId, ownerId: rows[0]!.id } : null;
}

export function automationSignals(
  read: AutomationSignalReader,
  dialect: 'pg' | 'sqlite',
  resolve: (actor: AutomationActor) => Promise<ResidentAgentOwner | null>,
  extra: Record<string, OwnerSignalSource> = {}
) {
  const groups = [
    sessionAutomationSignals(read, dialect),
    highlightAutomationSignals(read, dialect),
    todoAutomationSignals(read, dialect),
    agendaAutomationSignals(read),
    extra
  ];
  const signals: Record<string, OwnerSignalSource> = {};
  for (const [key, source] of groups.flatMap((group) => Object.entries(group))) {
    if (Object.hasOwn(signals, key)) throw new Error('Duplicate owner signal ' + key);
    signals[key] = source;
  }
  const snapshot = async (
    actor: AutomationActor,
    key: string,
    resource: string,
    view: 'changes' | 'current' = 'changes'
  ) => {
    const source = Object.hasOwn(signals, key) ? signals[key] : undefined;
    const owner = resource === 'owner' && source ? await resolve(actor) : null;
    if (!owner || !source) throw new Error('automation_source_scope_unavailable');
    return source.read(owner, new Date(), view);
  };
  /** The least trusted author among the records; an unknown source is external. */
  const trust = (key: string, records: readonly Record<string, unknown>[]): ContentTrust => {
    const source = Object.hasOwn(signals, key) ? signals[key] : undefined;
    return source
      ? lowestTrust([source.trust, ...records.map((record) => recordTrust(source.trust, record))])
      : 'external';
  };
  const plugin: Plugin.Object = {
    name: 'owner-automation-signals',
    inject: ['automation'],
    apply(ctx) {
      for (const key of Object.keys(signals)) {
        ctx.effect(() =>
          ctx.automation.registerChangeSource({
            key,
            async read(actor, resource, signal) {
              signal.throwIfAborted();
              const rows = await snapshot(actor, key, resource);
              signal.throwIfAborted();
              return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
            }
          })
        );
      }
    }
  };
  return { plugin, snapshot, trust };
}

export function ownerReviewAutomation(
  read: AutomationSignalReader,
  signals: ReturnType<typeof automationSignals>,
  hostTools: readonly string[] = []
) {
  return {
    /**
     * Tools go only to a run whose whole context the owner wrote: text from
     * anyone else must never reach a run that can act.
     */
    reviewTools(work: AutomationWork, context: string): readonly string[] {
      const asked = (work.input.reviewTools ?? []).filter((tool) => hostTools.includes(tool));
      if (!asked.length) return [];
      const rows = JSON.parse(context) as {
        source: string;
        records: Record<string, unknown>[];
      }[];
      return rows.every((row) => signals.trust(row.source, row.records) === 'owner') ? asked : [];
    },
    async validateDelivery(work: AutomationWork) {
      const target = work.input.targetSessionId;
      if (!target) return;
      const actor = { tenantId: work.run.tenantId, userId: work.run.ownerUserId };
      const binding = (
        await read(
          'SELECT id,owner_user_id,agent_id,status FROM resident_agents WHERE tenant_id=$1 AND home_session_id=$2',
          [actor.tenantId, target]
        )
      )[0];
      if (!binding && work.input.deliveryPolicy !== 'owner_review') return;
      if (
        !binding ||
        binding.owner_user_id !== actor.userId ||
        binding.agent_id !== work.input.agentId ||
        work.input.deliveryPolicy !== 'owner_review'
      )
        throw new AutomationAdmissionRefused('automation_delivery_scope_changed', true);
      if (binding.status !== 'active')
        throw new AutomationAdmissionRefused('resident_agent_paused', true);
    },
    async allowNotification(settled: AutomationRunSettled, now = new Date()) {
      if (settled.input.deliveryPolicy !== 'owner_review') return true;
      const [binding] = await read(
        'SELECT quiet_hours,status FROM resident_agents WHERE tenant_id=$1 AND home_session_id=$2 AND owner_user_id=$3 AND agent_id=$4',
        [
          settled.run.tenantId,
          settled.input.targetSessionId!,
          settled.run.ownerUserId,
          settled.input.agentId
        ]
      );
      if (!binding || binding.status !== 'active') return false;
      if (typeof binding.quiet_hours !== 'string') return true;
      const { start, end, timeZone } = automationQuietHoursSchema.parse(
        JSON.parse(binding.quiet_hours)
      );
      const local = new Intl.DateTimeFormat('en-GB', {
        timeZone,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
      }).format(now);
      return !(start < end ? local >= start && local < end : local >= start || local < end);
    },
    async deliveryContext(work: AutomationWork) {
      const actor = { tenantId: work.run.tenantId, userId: work.run.ownerUserId };
      const schedule = work.input.schedule;
      const change = schedule.kind === 'change';
      const keys = change ? [schedule.source!] : (work.input.reviewSources ?? []);
      try {
        const rows = await Promise.all(
          keys.map(async (key) => ({
            source: key,
            records: (
              await signals.snapshot(actor, key, 'owner', change ? 'changes' : 'current')
            ).slice(0, 20)
          }))
        );
        if (rows.every((row) => row.records.length === 0))
          throw new AutomationAdmissionRefused('automation_no_relevant_records', true);
        return JSON.stringify(rows);
      } catch (error) {
        if (error instanceof AutomationAdmissionRefused) throw error;
        throw new AutomationAdmissionRefused('automation_source_unavailable', true);
      }
    }
  };
}
