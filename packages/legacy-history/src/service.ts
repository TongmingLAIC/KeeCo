import { createHash } from 'node:crypto';

import type { MatterHistoryStore } from './sql-store.js';

import { effectiveMatterFacts, type MatterFact } from './facts.js';

import {
  matterInvalid,
  matterPurposeReadiness,
  matterUnavailable,
  type CollaborationMatterContext,
  type Matter,
  type MatterActor,
  type MatterEvent,
  type MatterListPage,
  type MatterListRequest,
  type MatterMemberRecord,
  type MatterMemoryView,
  type MatterQueryPosition,
  type MatterStats,
  type MatterSummary
} from './types.js';

function validActor(actor: MatterActor): MatterActor {
  const tenantId = actor.tenantId.trim();
  const userId = actor.userId.trim();
  if (tenantId === '' || userId === '') throw matterInvalid();
  return { tenantId, userId };
}

function cloneMatter(item: Matter): Matter {
  return {
    ...item,
    businessObjectRefs: [...item.businessObjectRefs],
    policyRefs: [...item.policyRefs]
  };
}

function wellFormed(value: string): boolean {
  // String.prototype.isWellFormed (ES2024); fall back to encodeURIComponent probe.
  const candidate = value as string & { isWellFormed?: () => boolean };
  if (typeof candidate.isWellFormed === 'function') return candidate.isWellFormed();
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

export class MatterHistoryReader {
  constructor(private readonly store: MatterHistoryStore) {}
  async goalBindings(actor: MatterActor, matterId: string) {
    actor = validActor(actor);
    matterId = matterId.trim();
    if (!matterId) throw matterInvalid();
    return this.store.goalBindings(actor, matterId);
  }
  async list(actor: MatterActor, limit: number): Promise<Matter[]> {
    actor = validActor(actor);
    if (limit < 1) limit = 50;
    if (limit > 100) throw matterInvalid();
    const items = await this.store.listAccessible(actor, limit);
    return items.map(cloneMatter);
  }
  async get(actor: MatterActor, matterId: string): Promise<Matter> {
    actor = validActor(actor);
    matterId = matterId.trim();
    if (matterId === '') throw matterInvalid();
    return cloneMatter(await this.store.getAccessible(actor, matterId));
  }
  async members(actor: MatterActor, matterId: string): Promise<MatterMemberRecord[]> {
    actor = validActor(actor);
    matterId = matterId.trim();
    if (matterId === '') throw matterInvalid();
    return this.store.listMembers(actor, matterId);
  }
  async collaborationContext(
    actor: MatterActor,
    collaborationId: string
  ): Promise<CollaborationMatterContext> {
    actor = validActor(actor);
    collaborationId = collaborationId.trim();
    if (collaborationId === '') throw matterInvalid();
    const records = await this.store.collaborationContext(actor, collaborationId);
    const result: CollaborationMatterContext = {
      collaborationId,
      mode: 'free',
      matters: records.map((record) => ({
        matter: cloneMatter(record.matter),
        binding: record.binding,
        purposeReadiness: matterPurposeReadiness(record.matter, record.activeGoalBindings),
        ownerDisplayName: record.ownerDisplayName,
        workspace: record.workspace,
        aggregates: record.aggregates
      }))
    };
    if (result.matters.length === 1) result.mode = 'matter_selected';
    else if (result.matters.length > 1) result.mode = 'multiple_matters';
    return result;
  }
  async query(actor: MatterActor, request: MatterListRequest): Promise<MatterListPage> {
    actor = validActor(actor);
    if (request.limit === 0) request.limit = 50;
    const relationship = request.relationship.trim() || 'all';
    const keyword = request.keyword.trim();
    if (
      request.limit < 1 ||
      request.limit > 100 ||
      !wellFormed(keyword) ||
      Array.from(keyword).length > 200 ||
      (relationship !== 'all' && relationship !== 'owned' && relationship !== 'participating') ||
      (request.state !== '' &&
        !['draft', 'active', 'blocked', 'completed', 'cancelled'].includes(request.state))
    ) {
      throw matterInvalid();
    }
    const filter = {
      limit: request.limit + 1,
      relationship,
      state: request.state,
      keyword,
      after: null as MatterQueryPosition | null
    };
    const scope = matterQueryScope(actor, relationship, request.state, keyword);
    if (request.cursor !== '') {
      filter.after = decodeMatterListCursor(request.cursor, scope);
    }
    let items = await this.store.queryAccessible(actor, filter);
    const page: MatterListPage = { items: [], nextCursor: '' };
    if (items.length > request.limit) {
      items = items.slice(0, request.limit);
      const last = items[items.length - 1]!.matter;
      const payload = JSON.stringify({
        Version: 1,
        UpdatedAt: last.updatedAt.toISOString(),
        ID: last.id,
        Scope: scope
      });
      page.nextCursor = base64UrlEncode(payload);
    }
    page.items = items.map((item) => ({ ...item, matter: cloneMatter(item.matter) }));
    return page;
  }
  async getSummary(actor: MatterActor, matterId: string): Promise<MatterSummary> {
    actor = validActor(actor);
    matterId = matterId.trim();
    if (matterId === '') throw matterInvalid();
    const item = await this.store.getAccessibleSummary(actor, matterId);
    return { ...item, matter: cloneMatter(item.matter) };
  }
  async memory(actor: MatterActor, matterId: string): Promise<MatterMemoryView> {
    actor = validActor(actor);
    matterId = matterId.trim();
    if (matterId === '') throw matterInvalid();
    return this.store.readMemory(actor, matterId);
  }
  async events(
    actor: MatterActor,
    matterId: string,
    after: number,
    limit: number
  ): Promise<MatterEvent[]> {
    actor = validActor(actor);
    matterId = matterId.trim();
    if (matterId === '' || after < 0 || limit < 1 || limit > 200) throw matterInvalid();
    return this.store.events(actor, matterId, after, limit);
  }
  async stats(actor: MatterActor): Promise<MatterStats> {
    actor = validActor(actor);
    return this.store.matterStats(actor);
  }
  async documents(
    actor: MatterActor,
    matterId: string
  ): Promise<{ readerUserId: string; matterFactRevision: number; matterRowVersion: number }> {
    actor = validActor(actor);
    matterId = matterId.trim();
    if (matterId === '') throw matterInvalid();
    const item = await this.store.getAccessible(actor, matterId);
    return {
      readerUserId: actor.userId,
      matterFactRevision: item.factRevision,
      matterRowVersion: item.rowVersion
    };
  }
  async matterFacts(
    actor: MatterActor,
    matterId: string,
    effectiveOnly: boolean
  ): Promise<MatterFact[]> {
    actor = validActor(actor);
    matterId = matterId.trim();
    const store = this.store;
    if (matterId === '') throw matterUnavailable();
    await this.store.getAccessible(actor, matterId);
    const facts = await store.loadMatterFacts(actor, matterId);
    return effectiveOnly ? effectiveMatterFacts(facts) : facts;
  }
}

function matterQueryScope(
  actor: MatterActor,
  relationship: string,
  state: string,
  keyword: string
): string {
  return createHash('sha256')
    .update([actor.tenantId, actor.userId, relationship, state, keyword].join('\u0000'))
    .digest('hex');
}

interface MatterListCursorPayload {
  Version: number;
  UpdatedAt: string;
  ID: string;
  Scope: string;
}

function base64UrlEncode(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function decodeMatterListCursor(value: string, scope: string): MatterQueryPosition {
  if (value.length > 2048) throw matterInvalid();
  let data: Buffer;
  try {
    data = Buffer.from(value, 'base64url');
  } catch {
    throw matterInvalid();
  }
  let cursor: MatterListCursorPayload;
  try {
    const text = data.toString('utf8');
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      throw new Error('bad');
    const keys = Object.keys(parsed).sort();
    if (keys.join(',') !== 'ID,Scope,UpdatedAt,Version') throw new Error('bad');
    cursor = parsed as MatterListCursorPayload;
  } catch {
    throw matterInvalid();
  }
  const updatedAt = new Date(cursor.UpdatedAt);
  if (
    cursor.Version !== 1 ||
    cursor.Scope !== scope ||
    Number.isNaN(updatedAt.getTime()) ||
    typeof cursor.ID !== 'string' ||
    cursor.ID.trim() === '' ||
    cursor.ID.length > 256
  ) {
    throw matterInvalid();
  }
  return { updatedAt, id: cursor.ID };
}
