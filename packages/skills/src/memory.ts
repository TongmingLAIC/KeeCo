import { assertExternalSkillTransition } from './external-source.js';
import {
  assetLocalization,
  mergeAssetLocalization,
  migrateAssetRecord,
  type AssetLocalization
} from '@keeco/contracts';
import { SkillError } from './types.js';
import type {
  SkillAssetMetaRecord,
  SkillDraftRecord,
  SkillRecord,
  SkillRevisionRecord,
  SkillRevocationRecord
} from './types.js';
import type { SkillStore } from './store.js';

const clone = <T>(value: T): T => structuredClone(value);

/** Shared deterministic domain transitions; SQLite reloads this state per transaction. */
export class SkillState implements SkillStore {
  readOnly(): Pick<SkillStore, 'getSkill' | 'getRevision' | 'listRevisions'> {
    return {
      getSkill: this.getSkill.bind(this),
      getRevision: this.getRevision.bind(this),
      listRevisions: this.listRevisions.bind(this)
    };
  }
  private skills = new Map<string, SkillRecord>();
  private drafts = new Map<string, SkillDraftRecord>();
  private revisions = new Map<string, SkillRevisionRecord>();
  private revocations = new Map<string, SkillRevocationRecord>();
  private assets = new Map<string, SkillAssetMetaRecord>();

  constructor(snapshot?: Record<string, [string, unknown][]>) {
    if (snapshot)
      for (const field of ['skills', 'drafts', 'revisions', 'revocations', 'assets'] as const) {
        const entries = (snapshot[field] ?? []).map(([key, value]) => {
          const record =
            field === 'skills'
              ? migrateAssetRecord(value as Record<string, unknown>)
              : { ...(value as Record<string, unknown>) };
          for (const date of ['createdAt', 'updatedAt'])
            if (typeof record[date] === 'string') record[date] = new Date(record[date]);
          return [key, record] as const;
        });
        (this[field] as Map<string, unknown>) = new Map(entries);
      }
  }
  snapshot(): Record<string, [string, unknown][]> {
    return Object.fromEntries(
      ['skills', 'drafts', 'revisions', 'revocations', 'assets'].map((field) => [
        field,
        [...(this[field as 'skills'] as Map<string, unknown>).entries()]
      ])
    );
  }

  async createSkill(record: SkillRecord): Promise<'created' | 'conflict'> {
    for (const existing of this.skills.values()) {
      if (existing.tenantId === record.tenantId && existing.key === record.key) return 'conflict';
    }
    this.skills.set(record.id, clone(record));
    return 'created';
  }

  async updateSkillProfile(
    tenantId: string,
    id: string,
    localization: AssetLocalization,
    now: Date,
    expectedLatestRevisionId?: string | null
  ): Promise<boolean> {
    const skill = this.skills.get(id);
    if (!skill || skill.tenantId !== tenantId) return false;
    if (
      expectedLatestRevisionId !== undefined &&
      (skill.status !== 'active' || skill.latestRevisionId !== expectedLatestRevisionId)
    )
      return false;
    Object.assign(skill, mergeAssetLocalization(skill, localization));
    skill.updatedAt = now;
    return true;
  }

  async updateSkillStatus(
    tenantId: string,
    id: string,
    status: SkillRecord['status'],
    now: Date
  ): Promise<boolean> {
    const skill = this.skills.get(id);
    if (!skill || skill.tenantId !== tenantId) return false;
    skill.status = status;
    skill.updatedAt = now;
    return true;
  }

  async getSkill(
    tenantId: string,
    key: { id?: string; key?: string }
  ): Promise<SkillRecord | null> {
    for (const skill of this.skills.values()) {
      if (skill.tenantId !== tenantId) continue;
      if (key.id && skill.id === key.id) return clone(skill);
      if (key.key && skill.key === key.key) return clone(skill);
    }
    return null;
  }

  async listSkills(tenantId: string, limit: number, offset = 0): Promise<SkillRecord[]> {
    return [...this.skills.values()]
      .filter((skill) => skill.tenantId === tenantId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .slice(offset, offset + limit)
      .map(clone);
  }

  async putDraft(record: SkillDraftRecord, expectedContentDigest?: string | null): Promise<void> {
    const key = JSON.stringify([record.tenantId, record.skillId, record.ownerUserId]);
    const current = this.drafts.get(key);
    if (
      expectedContentDigest !== undefined &&
      (current?.contentDigest ?? null) !== expectedContentDigest &&
      current?.contentDigest !== record.contentDigest
    )
      throw new SkillError('skill_conflict', 'Skill draft changed before this save');
    this.drafts.set(key, clone(record));
  }

  async getDraft(
    tenantId: string,
    skillId: string,
    ownerUserId: string
  ): Promise<SkillDraftRecord | null> {
    const draft = this.drafts.get(JSON.stringify([tenantId, skillId, ownerUserId]));
    return draft ? clone(draft) : null;
  }

  async deleteDraft(tenantId: string, skillId: string, ownerUserId: string): Promise<boolean> {
    return this.drafts.delete(JSON.stringify([tenantId, skillId, ownerUserId]));
  }

  private mustSkill(tenantId: string, skillId: string): SkillRecord {
    const skill = this.skills.get(skillId);
    if (!skill || skill.tenantId !== tenantId)
      throw new SkillError('skill_not_found', 'skill not found');
    return skill;
  }

  async appendRevision(
    input: Parameters<SkillStore['appendRevision']>[0]
  ): Promise<{ revision: SkillRevisionRecord; action: 'created' | 'skipped' }> {
    const skill = this.mustSkill(input.tenantId, input.skillId);
    if (input.expectedDraft) {
      const expected = input.expectedDraft;
      const draft = this.drafts.get(
        JSON.stringify([input.tenantId, input.skillId, expected.ownerUserId])
      );
      if (
        draft?.contentDigest !== expected.contentDigest ||
        skill.createdBy !== expected.ownerUserId ||
        (expected.localization !== undefined &&
          JSON.stringify(assetLocalization(skill)) !== JSON.stringify(expected.localization)) ||
        JSON.stringify(skill.name) !== JSON.stringify(expected.name) ||
        JSON.stringify(skill.description) !== JSON.stringify(expected.description)
      )
        throw new SkillError('skill_conflict', 'Confirmed Skill draft changed');
    }
    if (skill.status !== 'active') {
      throw new SkillError('skill_archived', 'archived skills accept no new revisions');
    }
    if (
      input.expectedLatestRevisionId !== undefined &&
      skill.latestRevisionId !== input.expectedLatestRevisionId
    )
      throw new SkillError('skill_conflict', 'Skill latest revision changed');
    if (
      input.skipIfLatestDigest !== undefined &&
      skill.latestRevisionDigest === input.skipIfLatestDigest &&
      skill.latestRevisionStatus === 'ready' &&
      !skill.latestRevisionRevoked &&
      skill.latestRevisionId !== null
    ) {
      const latest = this.revisions.get(skill.latestRevisionId);
      if (latest) return { revision: clone(latest), action: 'skipped' };
    }
    const revision: SkillRevisionRecord = {
      ...input.make(skill.latestRevisionNumber + 1, skill.latestRevisionId),
      revisionNumber: skill.latestRevisionNumber + 1,
      tenantId: input.tenantId,
      skillId: input.skillId
    };
    assertExternalSkillTransition(
      [...this.revisions.values()].filter(
        (row) => row.tenantId === input.tenantId && row.skillId === input.skillId
      ),
      revision
    );
    const profile = input.profile && mergeAssetLocalization(skill, input.profile);
    this.revisions.set(revision.id, clone(revision));
    if (profile) Object.assign(skill, profile);
    skill.latestRevisionId = revision.id;
    skill.latestRevisionNumber = revision.revisionNumber;
    skill.latestRevisionDigest = revision.manifestDigest;
    skill.latestRevisionStatus = revision.status;
    skill.latestRevisionRevoked = false;
    skill.latestOperations = revision.manifest
      ? ((revision.manifest as { operations?: string[] }).operations ?? [])
      : [];
    skill.updatedAt = input.now;
    return { revision: clone(revision), action: 'created' };
  }

  async getRevision(tenantId: string, id: string): Promise<SkillRevisionRecord | null> {
    const revision = this.revisions.get(id);
    return revision && revision.tenantId === tenantId ? clone(revision) : null;
  }

  async listRevisions(tenantId: string, skillId: string): Promise<SkillRevisionRecord[]> {
    return [...this.revisions.values()]
      .filter((revision) => revision.tenantId === tenantId && revision.skillId === skillId)
      .sort((a, b) => a.revisionNumber - b.revisionNumber)
      .map(clone);
  }

  async revokeRevision(input: {
    tenantId: string;
    revisionId: string;
    revocation: SkillRevocationRecord;
    now: Date;
  }): Promise<{ revocation: SkillRevocationRecord; replayed: boolean }> {
    const revision = this.revisions.get(input.revisionId);
    if (!revision || revision.tenantId !== input.tenantId)
      throw new SkillError('revision_not_found', 'revision not found');
    if (revision.revoked) {
      const existing = this.revocations.get(`${input.tenantId}${input.revisionId}`);
      if (existing) return { revocation: clone(existing), replayed: true };
    }
    this.revocations.set(`${input.tenantId}${input.revisionId}`, clone(input.revocation));
    revision.revoked = true;
    const skill = this.skills.get(revision.skillId);
    if (skill && skill.latestRevisionId === revision.id) {
      skill.latestRevisionRevoked = true;
      skill.updatedAt = input.now;
    }
    return { revocation: clone(input.revocation), replayed: false };
  }

  async getRevocation(tenantId: string, revisionId: string): Promise<SkillRevocationRecord | null> {
    const revocation = this.revocations.get(`${tenantId}${revisionId}`);
    return revocation ? clone(revocation) : null;
  }

  async putAssetMeta(record: SkillAssetMetaRecord): Promise<'created' | 'exists'> {
    const key = `${record.tenantId}${record.contentDigest}`;
    if (this.assets.has(key)) return 'exists';
    this.assets.set(key, clone(record));
    return 'created';
  }

  async getAssetMeta(
    tenantId: string,
    contentDigest: string
  ): Promise<SkillAssetMetaRecord | null> {
    const meta = this.assets.get(`${tenantId}${contentDigest}`);
    return meta ? clone(meta) : null;
  }
}

export class InMemorySkillStore extends SkillState {}
