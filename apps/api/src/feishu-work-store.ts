import { defineTable, type StorageEngine, type StorageTransaction } from '@keeco/storage';
import type { SecretsBox } from '@keeco/secrets';
import { newEntityId } from '@keeco/ids';
import { OwnerItems } from '@keeco/execution-plane';
import type { FeishuWorkCard, FeishuWorkSettings, FeishuWorkCoverage } from '@keeco/contracts';
import type { ResidentAgentOwner } from './resident-agent-store.js';

export const workTable = defineTable({
  name: 'feishu_work_subscriptions',
  columns: {
    tenant_id: { type: 'text' },
    owner_id: { type: 'text' },
    revision: { type: 'integer' },
    generation: { type: 'integer' },
    payload: { type: 'text' }
  },
  unique: [['tenant_id', 'owner_id']]
});
export const workRunsTable = defineTable({
  name: 'feishu_work_reviews',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    owner_id: { type: 'text' },
    subscription_id: { type: 'text' },
    started_at: { type: 'timestamp' },
    finished_at: { type: 'timestamp', nullable: true },
    outcome: { type: 'text' },
    read_count: { type: 'integer' },
    finding_count: { type: 'integer' }
  },
  indexes: [{ name: 'feishu_work_reviews_owner', columns: ['tenant_id', 'owner_id', 'started_at'] }]
});

export type ReviewCard = FeishuWorkCard & {
  reviewId: string;
  snooze?: string;
  itemRevision?: number;
  nextCheck?: string;
  hidden?: boolean;
};
export type ReviewState = {
  id: string;
  home: string;
  settings: FeishuWorkSettings;
  enabled: boolean;
  updatedAt: string;
  checkedAt?: string;
  briefAt?: string;
  nextPoll: number;
  error?: string;
  coverage: FeishuWorkCoverage[];
  cursors: Record<string, string>;
  cards: ReviewCard[];
  notices: { id: string; cardId?: string }[];
  lastInput?: string;
  separated?: Record<string, string>;
  budget?: { day: string; calls: number };
  lease?: { id: string; until: number };
};
export type WorkSnapshot = { revision: number; generation: number; data: ReviewState | null };
export class ReviewError extends Error {
  constructor(
    message: string,
    readonly status = 409
  ) {
    super(message);
  }
}
export function requireReview(
  ok: unknown,
  message = '工作状态已更新，请刷新后再试。',
  status = 409
): asserts ok {
  if (!ok) throw new ReviewError(message, status);
}

type Scope = Pick<ResidentAgentOwner, 'tenantId' | 'ownerId'>;
const args = (a: Scope) => [a.tenantId, a.ownerId];
const scope = 'tenant_id=? AND owner_id=?';
const aad = (a: Scope, revision: number, generation: number) =>
  new TextEncoder().encode(JSON.stringify(['feishu-work', ...args(a), revision, generation]));
export class WorkStore {
  constructor(
    private readonly engine: StorageEngine,
    private readonly box: () => Promise<Pick<SecretsBox, 'decrypt' | 'encrypt'>>
  ) {}
  async managedItemIds(a: Scope) {
    const { data } = await this.load(a);
    return data?.enabled
      ? data.cards.flatMap((c) =>
          c.itemId && (c.state === 'waiting' || c.state === 'open' || c.state === 'candidate')
            ? [c.itemId]
            : []
        )
      : [];
  }
  async load(a: Scope): Promise<WorkSnapshot> {
    const row = (
      await this.engine.query(
        'SELECT revision,generation,payload FROM feishu_work_subscriptions WHERE ' + scope,
        args(a)
      )
    ).rows[0];
    if (!row) return { revision: 0, generation: 0, data: null };
    const revision = Number(row.revision),
      generation = Number(row.generation);
    const data = row.payload
      ? (JSON.parse(
          (await this.box()).decrypt(String(row.payload), aad(a, revision, generation))
        ) as ReviewState)
      : null;
    return { revision, generation, data };
  }
  async current(a: ResidentAgentOwner, s: WorkSnapshot) {
    const row = (
      await this.engine.query(
        'SELECT generation FROM feishu_work_subscriptions WHERE ' + scope,
        args(a)
      )
    ).rows[0];
    return Number(row?.generation ?? 0) === s.generation;
  }
  async write(
    a: ResidentAgentOwner,
    s: WorkSnapshot,
    data: ReviewState | null,
    options: {
      configure?: boolean;
      requireActive?: boolean;
      commit?: (tx: StorageTransaction, items: OwnerItems) => Promise<void>;
    } = {}
  ): Promise<WorkSnapshot> {
    const box = await this.box();
    const generation = s.generation + 1;
    const revision = s.revision + (options.configure ? 1 : 0);
    return this.engine.transact(async (tx) => {
      await tx.lock('feishu-work:' + a.tenantId + ':' + a.ownerId);
      const row = (
        await tx.query('SELECT generation FROM feishu_work_subscriptions WHERE ' + scope, args(a))
      ).rows[0];
      requireReview(Number(row?.generation ?? 0) === s.generation);
      if (options.requireActive && data) {
        const active = await tx.query(
          "SELECT id FROM resident_agents WHERE tenant_id=? AND owner_id=? AND owner_user_id=? AND home_session_id=? AND status='active'",
          [...args(a), a.userId, data.home]
        );
        requireReview(active.rows.length === 1, 'KeeBot 已暂停或所属账号已改变。');
      }
      if (options.configure) {
        await tx.query(
          "UPDATE feishu_work_reviews SET outcome='interrupted',finished_at=? WHERE " +
            scope +
            " AND outcome='running'",
          [new Date().toISOString(), ...args(a)]
        );
      }
      await options.commit?.(tx, new OwnerItems(tx));
      const payload = data ? box.encrypt(JSON.stringify(data), aad(a, revision, generation)) : '';
      await tx.query(
        'INSERT INTO feishu_work_subscriptions(tenant_id,owner_id,revision,generation,payload) VALUES(?,?,?,?,?) ON CONFLICT(tenant_id,owner_id) DO UPDATE SET revision=excluded.revision,generation=excluded.generation,payload=excluded.payload',
        [...args(a), revision, generation, payload]
      );
      return { revision, generation, data };
    });
  }
  async claim(a: ResidentAgentOwner, s: WorkSnapshot, now: Date) {
    const data = s.data;
    requireReview(
      data?.enabled && (!data.lease || data.lease.until <= now.valueOf()),
      '已有检查正在运行。'
    );
    const lease = { id: newEntityId(), until: now.valueOf() + 180000 };
    return this.write(
      a,
      s,
      { ...data, lease },
      {
        requireActive: true,
        commit: async (tx) => {
          await tx.query(
            "UPDATE feishu_work_reviews SET outcome='interrupted',finished_at=? WHERE " +
              scope +
              " AND outcome='running'",
            [now.toISOString(), ...args(a)]
          );
          await tx.query('DELETE FROM feishu_work_reviews WHERE ' + scope + ' AND started_at<?', [
            ...args(a),
            new Date(now.valueOf() - 30 * 86400000).toISOString()
          ]);
          await tx.query(
            "INSERT INTO feishu_work_reviews(id,tenant_id,owner_id,subscription_id,started_at,outcome,read_count,finding_count) VALUES(?,?,?,?,?,'running',0,0)",
            [lease.id, ...args(a), data.id, now.toISOString()]
          );
        }
      }
    );
  }
}
