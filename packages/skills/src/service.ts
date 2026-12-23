import { readSkillExternalSource, type SkillExternalSource } from './external-source.js';
import { readSkillImportedSource, type SkillImportedSource } from './imported-source.js';
import {
  externalSkillManifest,
  readExternalSkillDocument,
  type SkillExternalPackageAccess
} from './external-package.js';
import type { Principal } from '@keeco/contracts';
import {
  nativeSkillAuthor,
  validateNativeSkill,
  NATIVE_SKILL_PRODUCER,
  type SkillCreationEvidence
} from './native-authoring.js';
import {
  assetLocalization,
  localizedAsset,
  mergeAssetLocalization,
  type AssetText,
  type AssetLocalization
} from '@keeco/contracts';
import { isEntityId, newEntityId } from '@keeco/ids';
import {
  canonicalSkillManifest,
  digestPattern,
  identifierPattern,
  sha256Digest,
  type SkillManifest
} from './manifest.js';
import { readInstructionDocument, type SkillArtifactAccess } from './instruction.js';
import { SkillError } from './types.js';
import type {
  SkillAssetMetaRecord,
  SkillDraftRecord,
  SkillRecord,
  SkillRevisionRecord,
  SkillRevocationRecord
} from './types.js';
import type { SkillStore } from './store.js';
import { upsertInstructionSkill } from './builtin.js';

const newId = (_prefix: string) => newEntityId();

const DRAFT_SOURCE_REF_PATTERN = /^(experience|conversion):/;
const MAX_DRAFT_SOURCE_REF = 160;
const MAX_DRAFT_CONTENT_BYTES = 64 * 1024;

function requireDraftOwner(ownerUserId: string): void {
  if (typeof ownerUserId !== 'string' || ownerUserId.trim() === '')
    throw new SkillError('invalid_draft', 'draft author is required');
}

export class SkillService {
  constructor(
    private readonly store: SkillStore,
    private readonly now: () => Date = () => new Date(),
    /**
     * E01 round-6 byte-read port: when present, v2 publishing requires every
     * asset digest to be proven by THIS tenant's live artifact record, and
     * readInstruction reads bytes only through that proof. Absent (legacy
     * assembly), v2 reads fail closed — a digest alone never authorizes.
     */
    private readonly artifacts?: SkillArtifactAccess,
    private readonly externalPackages?: SkillExternalPackageAccess
  ) {}

  async ensureBuiltinInstruction(
    input: Pick<
      Parameters<typeof upsertInstructionSkill>[1],
      'tenantId' | 'actor' | 'key' | 'name' | 'description' | 'instruction'
    >
  ): Promise<void> {
    try {
      await upsertInstructionSkill(this, input);
    } catch (error) {
      if (!(error instanceof SkillError) || error.code !== 'skill_key_conflict') throw error;
    }
  }

  withReadCommitGuard<T>(tenantId: string, task: () => Promise<T>): Promise<T> {
    if (!this.store.withReadCommitGuard)
      throw new SkillError('invalid_revision', 'Skill storage has no consumer commit guard');
    return this.store.withReadCommitGuard(tenantId, task);
  }

  readOnly(): Pick<SkillService, 'getSkill' | 'getRevision' | 'listRevisions' | 'readInstruction'> {
    const reader = this.store.readOnly?.();
    if (!reader) throw new SkillError('invalid_revision', 'Skill storage has no read-only view');
    const getRevision = async (tenantId: string, revisionId: string) => {
      const revision = await reader.getRevision(tenantId, revisionId);
      if (!revision) throw new SkillError('revision_not_found', 'revision not found');
      readSkillExternalSource(revision.externalSource);
      return revision;
    };
    return {
      getSkill: async (tenantId, key) => {
        const skill = await reader.getSkill(tenantId, key);
        if (!skill) throw new SkillError('skill_not_found', 'skill not found');
        return skill;
      },
      getRevision,
      listRevisions: (tenantId, id) => reader.listRevisions(tenantId, id),
      readInstruction: async (tenantId, revisionId, options) =>
        this.instructionDocument(tenantId, await getRevision(tenantId, revisionId), options)
    };
  }

  /** Trusted source import; the public authoring body never supplies a manifest or source proof here. */
  async importExternalRevision(principal: Principal, input: SkillExternalSource) {
    const source = readSkillExternalSource(input);
    if (
      !source ||
      !this.externalPackages ||
      (principal.kind !== 'account' && principal.kind !== 'local-owner') ||
      !(await this.externalPackages.authorize(principal))
    )
      throw new SkillError('skill_forbidden', 'Verified external source access is required');
    const { tenantId, userId: actor } = principal.scope;
    const files = await this.externalPackages.read(tenantId, source);
    try {
      const { canonical } = externalSkillManifest(source, files);
      const key = `external.${source.itemId}`;
      let skill = await this.store.getSkill(tenantId, { key });
      if (!skill) {
        try {
          skill = await this.createSkill({
            tenantId,
            actor,
            key,
            name: source.entryPath.split('/').at(-2) ?? 'Skill'
          });
        } catch (error) {
          if (!(error instanceof SkillError) || error.code !== 'skill_key_conflict') throw error;
          skill = await this.store.getSkill(tenantId, { key });
        }
      }
      if (!skill || skill.creation || skill.createdBy !== actor || skill.status !== 'active')
        throw new SkillError('skill_forbidden', 'Original external skill owner is unavailable');
      for (let retry = 0; retry < 4; retry++) {
        const current = await this.mustSkill(tenantId, skill.id);
        const revisions = await this.store.listRevisions(tenantId, skill.id);
        if (
          current.status !== 'active' ||
          current.createdBy !== actor ||
          current.creation ||
          !(await this.externalPackages.authorize(principal))
        )
          throw new SkillError('skill_forbidden', 'External source access changed');
        const existing = revisions.find(
          (row) => row.externalSource?.versionId === source.versionId
        );
        if (existing) {
          if (
            existing.revoked ||
            existing.manifestDigest !== canonical.digest ||
            JSON.stringify(readSkillExternalSource(existing.externalSource)) !==
              JSON.stringify(source)
          )
            throw new SkillError(
              'invalid_revision',
              'External version differs from its retained source'
            );
          return { skill: current, revision: existing, action: 'skipped' as const };
        }
        try {
          const result = await this.store.appendRevision({
            tenantId,
            skillId: skill.id,
            now: this.now(),
            expectedLatestRevisionId: current.latestRevisionId,
            make: () => ({
              id: newEntityId(),
              externalSource: source,
              status: 'ready',
              manifest: canonical.manifest,
              manifestDigest: canonical.digest,
              sourceDigest: `sha256:${source.inventoryDigest}`,
              reasonCodes: [],
              revoked: false,
              createdBy: actor,
              createdAt: this.now()
            })
          });
          return { skill: await this.mustSkill(tenantId, skill.id), ...result };
        } catch (error) {
          if (!(error instanceof SkillError) || error.code !== 'skill_conflict') throw error;
        }
      }
      throw new SkillError('skill_conflict', 'External skill changed during import');
    } finally {
      for (const file of files) file.content.fill(0);
    }
  }

  async createSkill(
    input: AssetLocalization & {
      tenantId: string;
      key: string;
      name: AssetText;
      description?: AssetText | undefined;
      actor: string;
    }
  ): Promise<SkillRecord> {
    return this.createOwnedSkill(input);
  }

  private async createOwnedSkill(
    input: Parameters<SkillService['createSkill']>[0],
    creation?: SkillCreationEvidence
  ): Promise<SkillRecord> {
    const key = input.key.trim();
    const name = localizedAsset(input, 'zh-CN').name.trim();
    const description = localizedAsset(input, 'zh-CN').description.trim();
    if (
      input.tenantId.trim() === '' ||
      input.actor.trim() === '' ||
      name === '' ||
      name.length > 200 ||
      description.length > 8000 ||
      !identifierPattern.test(key)
    ) {
      throw new SkillError('invalid_skill', 'skill identity fields are invalid');
    }
    const now = this.now();
    const record: SkillRecord = {
      ...(creation ? { creation } : {}),
      id: newId('skl'),
      tenantId: input.tenantId,
      key,
      ...assetLocalization(input),
      name: assetLocalization(input).name ?? assetLocalization({ name: name }).name ?? '',
      description:
        assetLocalization(input).description ??
        assetLocalization({ description: description }).description ??
        '',
      status: 'active',
      latestRevisionId: null,
      latestRevisionNumber: 0,
      latestRevisionDigest: null,
      latestRevisionStatus: null,
      latestRevisionRevoked: false,
      latestOperations: [],
      createdBy: input.actor,
      createdAt: now,
      updatedAt: now
    };
    if ((await this.store.createSkill(record)) === 'conflict') {
      throw new SkillError('skill_key_conflict', `skill key "${key}" already exists`);
    }
    return record;
  }

  /** Plain instruction authoring uses the same manifest as instruction-only
   * imports. A stable identity lets retries finish an interrupted publication
   * without creating duplicate projects or overwriting a later revision. */
  async createFromInstruction(
    input: AssetLocalization & {
      tenantId: string;
      actor: string;
      key?: string;
      name: AssetText;
      description?: AssetText | undefined;
      instruction: string;
    }
  ): Promise<SkillRecord> {
    return this.authorInstruction(input);
  }

  async createNativeFromInstruction(
    principal: Principal,
    input: Parameters<SkillService['createFromInstruction']>[0]
  ): Promise<SkillRecord> {
    return this.authorInstruction(input, principal);
  }

  private async authorInstruction(
    input: Parameters<SkillService['createFromInstruction']>[0],
    principal?: Principal
  ): Promise<SkillRecord> {
    const canonical = canonicalSkillManifest({
      ...assetLocalization(input),
      instructionTemplate: input.instruction,
      inputSchemaDigest: sha256Digest('{}'),
      outputSchemaDigest: sha256Digest('{}'),
      operations: ['execute']
    });
    const creation: SkillCreationEvidence | undefined = principal
      ? {
          schemaVersion: 1,
          producer: NATIVE_SKILL_PRODUCER,
          creator: nativeSkillAuthor(principal, input.tenantId, input.actor),
          scope: { tenantId: input.tenantId, userId: input.actor },
          initialManifestDigest: validateNativeSkill(canonical.manifest).digest
        }
      : undefined;
    const key =
      input.key ??
      `authored.${sha256Digest(
        JSON.stringify([
          input.actor,
          localizedAsset(input, 'zh-CN').name.trim(),
          localizedAsset(input, 'zh-CN').description,
          canonical.digest
        ])
      ).slice(7, 39)}`;
    let skill: SkillRecord;
    try {
      skill = await this.createOwnedSkill({ ...input, key }, creation);
    } catch (error) {
      if (!(error instanceof SkillError) || error.code !== 'skill_key_conflict') throw error;
      skill = await this.getSkill(input.tenantId, { key });
      if (
        (creation &&
          (!skill.creation ||
            skill.creation.schemaVersion !== creation.schemaVersion ||
            skill.creation.producer !== creation.producer ||
            skill.creation.creator.kind !== creation.creator.kind ||
            skill.creation.creator.id !== creation.creator.id ||
            skill.creation.scope.tenantId !== creation.scope.tenantId ||
            skill.creation.scope.userId !== creation.scope.userId ||
            skill.creation.initialManifestDigest !== creation.initialManifestDigest)) ||
        skill.createdBy !== input.actor ||
        skill.status !== 'active' ||
        localizedAsset(skill, 'zh-CN').name !== localizedAsset(input, 'zh-CN').name.trim() ||
        localizedAsset(skill, 'zh-CN').description !== localizedAsset(input, 'zh-CN').description
      )
        throw new SkillError('skill_key_conflict', 'This skill key is already in use.');
    }
    if (skill.latestRevisionId) {
      const revision = await this.getRevision(input.tenantId, skill.latestRevisionId);
      if (
        revision.manifestDigest !== canonical.digest ||
        revision.revoked ||
        revision.status !== 'ready'
      )
        throw new SkillError(
          'skill_key_conflict',
          'This skill already has another revision. Open it to edit.'
        );
      return skill;
    }
    try {
      await this.appendRevision(
        {
          tenantId: input.tenantId,
          skillId: skill.id,
          actor: input.actor,
          manifest: canonical.manifest,
          sourceDigest: sha256Digest(input.instruction),
          expectedLatestRevisionId: null
        },
        principal
      );
    } catch (error) {
      if (!(error instanceof SkillError) || error.code !== 'skill_conflict') throw error;
      const current = await this.getSkill(input.tenantId, { id: skill.id });
      if (
        current.status !== 'active' ||
        current.latestRevisionDigest !== canonical.digest ||
        current.latestRevisionStatus !== 'ready' ||
        current.latestRevisionRevoked
      )
        throw error;
      return current;
    }
    return this.getSkill(input.tenantId, { id: skill.id });
  }

  async updateProfile(
    input: AssetLocalization & {
      tenantId: string;
      skillId: string;
      name?: AssetText | undefined;
      description?: AssetText | undefined;
      expectedLatestRevisionId?: string | null;
    }
  ): Promise<SkillRecord> {
    const skill = await this.mustSkill(input.tenantId, input.skillId);
    if (skill.status !== 'active') {
      throw new SkillError('skill_archived', 'archived skills accept no profile updates');
    }
    const merged = mergeAssetLocalization(skill, input);
    const name = localizedAsset(merged, 'zh-CN').name.trim();
    const description = localizedAsset(merged, 'zh-CN').description.trim();
    if (name === '' || name.length > 200 || description.length > 8000) {
      throw new SkillError('invalid_skill', 'skill profile fields are invalid');
    }
    const updated = await this.store.updateSkillProfile(
      input.tenantId,
      skill.id,
      assetLocalization(input),
      this.now(),
      input.expectedLatestRevisionId
    );
    if (!updated && input.expectedLatestRevisionId !== undefined)
      throw new SkillError('skill_conflict', 'Skill latest revision changed');
    return this.mustSkill(input.tenantId, skill.id);
  }

  async archiveSkill(tenantId: string, skillId: string): Promise<SkillRecord> {
    const skill = await this.mustSkill(tenantId, skillId);
    await this.store.updateSkillStatus(tenantId, skill.id, 'archived', this.now());
    return this.mustSkill(tenantId, skill.id);
  }

  async restoreSkill(tenantId: string, skillId: string): Promise<SkillRecord> {
    const skill = await this.mustSkill(tenantId, skillId);
    await this.store.updateSkillStatus(tenantId, skill.id, 'active', this.now());
    return this.mustSkill(tenantId, skill.id);
  }

  async getSkill(tenantId: string, key: { id?: string; key?: string }): Promise<SkillRecord> {
    const skill = await this.store.getSkill(tenantId, key);
    if (!skill) throw new SkillError('skill_not_found', 'skill not found');
    return skill;
  }

  async listSkills(tenantId: string, limit?: number): Promise<SkillRecord[]> {
    if (limit !== undefined)
      return this.store.listSkills(tenantId, Math.min(Math.max(limit, 1), 200));
    const result: SkillRecord[] = [];
    for (let offset = 0; ; offset += 200) {
      const page = await this.store.listSkills(tenantId, 200, offset);
      result.push(...page);
      if (page.length < 200) return result;
    }
  }

  /**
   * Private authoring draft. Digest rule mirrors the legacy DraftContentDigest:
   * sha256 over JSON [sourceRef, sourceDigest, content]; sourceRef must carry
   * an experience:/conversion: provenance prefix. A saved draft is never a
   * runtime capability.
   */
  async putDraft(input: {
    tenantId: string;
    skillId: string;
    ownerUserId: string;
    sourceRef: string;
    sourceDigest: string;
    content: string;
    expectedContentDigest?: string | null;
  }): Promise<SkillDraftRecord> {
    return this.writeDraft(input, false);
  }

  /** Trusted Session authoring port. Caller proves actual Session ownership;
   * ordinary draft HTTP input cannot invent this provenance. */
  async putSessionDraft(input: {
    tenantId: string;
    skillId: string;
    ownerUserId: string;
    sessionId: string;
    sourceDigest: string;
    content: string;
    expectedContentDigest: string | null;
  }): Promise<SkillDraftRecord> {
    if (!isEntityId(input.sessionId))
      throw new SkillError('invalid_draft', 'Session identity required');
    const skill = await this.mustSkill(input.tenantId, input.skillId);
    if (skill.createdBy !== input.ownerUserId || skill.status !== 'active')
      throw new SkillError(
        'invalid_draft',
        'Only the active Skill owner can create a Session draft'
      );
    return this.writeDraft({ ...input, sourceRef: `session:${input.sessionId}` }, true);
  }

  private async writeDraft(
    input: {
      tenantId: string;
      skillId: string;
      ownerUserId: string;
      sourceRef: string;
      sourceDigest: string;
      content: string;
      expectedContentDigest?: string | null;
    },
    sessionSource: boolean
  ): Promise<SkillDraftRecord> {
    requireDraftOwner(input.ownerUserId);
    await this.mustSkill(input.tenantId, input.skillId);
    const sourceRef = input.sourceRef.trim();
    const sourceDigest = input.sourceDigest.trim();
    const contentBytes = new TextEncoder().encode(input.content);
    // Lone surrogates make the string ill-formed (UTF-8 would be lossy).
    const wellFormed =
      !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(input.content);
    if (
      sourceRef === '' ||
      sourceRef.length > MAX_DRAFT_SOURCE_REF ||
      !(sessionSource ? /^session:/.test(sourceRef) : DRAFT_SOURCE_REF_PATTERN.test(sourceRef)) ||
      !digestPattern.test(sourceDigest) ||
      input.content.trim() === '' ||
      contentBytes.byteLength > MAX_DRAFT_CONTENT_BYTES ||
      !wellFormed ||
      input.content.includes('\0')
    ) {
      throw new SkillError('invalid_draft', 'draft fields are invalid');
    }
    const record: SkillDraftRecord = {
      tenantId: input.tenantId,
      skillId: input.skillId,
      ownerUserId: input.ownerUserId,
      sourceRef,
      sourceDigest,
      content: input.content,
      contentDigest: sha256Digest(JSON.stringify([sourceRef, sourceDigest, input.content])),
      updatedAt: this.now()
    };
    if (
      input.expectedContentDigest !== undefined &&
      input.expectedContentDigest !== null &&
      !digestPattern.test(input.expectedContentDigest)
    )
      throw new SkillError('invalid_draft', 'Expected draft digest must be sha256');
    await this.store.putDraft(record, input.expectedContentDigest);
    return record;
  }

  getDraft(
    tenantId: string,
    skillId: string,
    ownerUserId: string
  ): Promise<SkillDraftRecord | null> {
    requireDraftOwner(ownerUserId);
    return this.store.getDraft(tenantId, skillId, ownerUserId);
  }

  discardDraft(tenantId: string, skillId: string, ownerUserId: string): Promise<boolean> {
    requireDraftOwner(ownerUserId);
    return this.store.deleteDraft(tenantId, skillId, ownerUserId);
  }

  /** Asset metadata registration; bytes are the caller's/P13's responsibility. */
  async registerAssetMeta(input: {
    tenantId: string;
    mediaType: string;
    sizeBytes: number;
    contentDigest: string;
    actor: string;
  }): Promise<{ meta: SkillAssetMetaRecord; created: boolean }> {
    if (input.tenantId.trim() === '' || input.actor.trim() === '') {
      throw new SkillError('invalid_manifest', 'tenant/actor required');
    }
    const meta: SkillAssetMetaRecord = {
      tenantId: input.tenantId,
      contentDigest: input.contentDigest.trim(),
      mediaType: input.mediaType.trim(),
      sizeBytes: input.sizeBytes,
      createdBy: input.actor,
      createdAt: this.now()
    };
    const outcome = await this.store.putAssetMeta(meta);
    return { meta, created: outcome === 'created' };
  }

  getAssetMeta(tenantId: string, contentDigest: string): Promise<SkillAssetMetaRecord | null> {
    return this.store.getAssetMeta(tenantId, contentDigest);
  }

  /**
   * Publish an immutable revision. Identical-manifest republish is an
   * idempotent skip (returns the latest revision unchanged); any asset digest
   * change forces a new revision number. E01 round-6: with the artifact port
   * assembled, a v2 closure is only publishable when EVERY asset digest is
   * proven by this tenant's live artifact record at exactly the declared
   * size — the upload/association path is the artifact plane itself, never
   * an unverified metadata declaration.
   */
  async publishRevision(input: {
    tenantId: string;
    skillId: string;
    manifest: SkillManifest;
    sourceDigest?: string;
    actor: string;
    importedSource?: SkillImportedSource | null;
    expectedLatestRevisionId?: string | null;
    profile?: AssetLocalization;
    replayCommittedEdit?: boolean;
    expectedDraft?: {
      ownerUserId: string;
      contentDigest: string;
      localization?: AssetLocalization;
      name: AssetText;
      description: AssetText;
    };
  }): Promise<{ revision: SkillRevisionRecord; action: 'created' | 'skipped' }> {
    return this.appendRevision(input);
  }

  async publishNativeRevision(
    principal: Principal,
    input: Parameters<SkillService['publishRevision']>[0]
  ) {
    return this.appendRevision(input, principal);
  }

  private async appendRevision(
    input: Parameters<SkillService['publishRevision']>[0],
    principal?: Principal
  ): Promise<{ revision: SkillRevisionRecord; action: 'created' | 'skipped' }> {
    if (
      (await this.store.listRevisions(input.tenantId, input.skillId)).some(
        (revision) => revision.externalSource != null
      )
    )
      throw new SkillError(
        'invalid_revision',
        'External skill revisions require their original verified source'
      );
    const author = principal
      ? nativeSkillAuthor(principal, input.tenantId, input.actor)
      : undefined;
    const importedSource = readSkillImportedSource(input.importedSource ?? null);
    if (importedSource && author)
      throw new SkillError(
        'invalid_revision',
        'Import provenance cannot be combined with native authoring'
      );
    if (input.actor.trim() === '') throw new SkillError('invalid_revision', 'actor required');
    const canonical = canonicalSkillManifest({
      ...input.manifest,
      ...assetLocalization(input.manifest),
      i18n: input.manifest.i18n ?? { defaultLocale: 'zh-CN', translations: {} }
    });
    const native = author ? validateNativeSkill(input.manifest) : undefined;
    const sourceDigest = native
      ? native.entry.contentDigest
      : input.sourceDigest?.trim() || canonical.digest;
    if (!digestPattern.test(sourceDigest)) {
      throw new SkillError('invalid_revision', 'sourceDigest must be sha256:<hex>');
    }
    if (this.artifacts && (canonical.manifest.assets?.length ?? 0) > 0) {
      for (const asset of canonical.manifest.assets ?? []) {
        const proof = await this.artifacts.liveArtifactByDigest(
          input.tenantId,
          asset.contentDigest
        );
        if (!proof || proof.status !== 'available' || proof.digest !== asset.contentDigest)
          throw new SkillError(
            'skill_bytes_missing',
            `asset ${asset.path} has no available artifact record in this tenant; upload the bytes through the artifact plane before publishing`
          );
        if (proof.sizeBytes !== asset.sizeBytes)
          throw new SkillError(
            'skill_bytes_missing',
            `asset ${asset.path} declares ${asset.sizeBytes} bytes but the tenant's artifact holds ${proof.sizeBytes}; publish refused`
          );
      }
    }
    // The editor may have lost the response to its own committed POST. Allow
    // reuse of that exact active head; the store still fences subsequent edits.
    let base = input.expectedLatestRevisionId;
    if (input.replayCommittedEdit && base !== undefined) {
      const head = await this.mustSkill(input.tenantId, input.skillId);
      if (
        head.latestRevisionStatus === 'ready' &&
        !head.latestRevisionRevoked &&
        head.latestRevisionDigest === canonical.digest
      )
        base = head.latestRevisionId;
    }
    return this.store.appendRevision({
      tenantId: input.tenantId,
      skillId: input.skillId,
      now: this.now(),
      skipIfLatestDigest: canonical.digest,
      ...(base !== undefined ? { expectedLatestRevisionId: base } : {}),
      ...(input.profile ? { profile: input.profile } : {}),
      ...(input.expectedDraft ? { expectedDraft: input.expectedDraft } : {}),
      make: (_number, predecessorRevisionId) => {
        const id = newId('srev');
        return {
          id,
          ...(importedSource ? { importedSource } : {}),
          ...(native && author
            ? {
                nativeBuild: {
                  schemaVersion: 1 as const,
                  producer: NATIVE_SKILL_PRODUCER,
                  validator: 'inline-instruction-v1' as const,
                  author,
                  scope: { tenantId: input.tenantId, userId: input.actor },
                  skillId: input.skillId,
                  revisionId: id,
                  predecessorRevisionId,
                  manifestDigest: canonical.digest,
                  entryContentDigest: native.entry.contentDigest,
                  sourceDigest
                }
              }
            : {}),
          status: 'ready',
          manifest: canonical.manifest,
          manifestDigest: canonical.digest,
          sourceDigest,
          reasonCodes: [],
          revoked: false,
          createdBy: input.actor,
          createdAt: this.now()
        };
      }
    });
  }

  /** Blocked import placeholder: reason codes recorded, no manifest attached. */
  async recordNeedsResolution(input: {
    tenantId: string;
    skillId: string;
    sourceDigest: string;
    reasonCodes: string[];
    actor: string;
  }): Promise<SkillRevisionRecord> {
    const reasonCodes = input.reasonCodes.map((code) => code.trim());
    if (
      input.actor.trim() === '' ||
      !digestPattern.test(input.sourceDigest.trim()) ||
      reasonCodes.length === 0 ||
      reasonCodes.some((code) => !identifierPattern.test(code))
    ) {
      throw new SkillError('invalid_revision', 'needs-resolution revision fields are invalid');
    }
    const { revision } = await this.store.appendRevision({
      tenantId: input.tenantId,
      skillId: input.skillId,
      now: this.now(),
      make: () => ({
        id: newId('srev'),
        status: 'needs_resolution',
        manifest: null,
        manifestDigest: null,
        sourceDigest: input.sourceDigest.trim(),
        reasonCodes,
        revoked: false,
        createdBy: input.actor,
        createdAt: this.now()
      })
    });
    return revision;
  }

  /** Tombstone a revision. Repeat calls replay the first revocation. */
  async revokeRevision(input: {
    tenantId: string;
    revisionId: string;
    reasonCode: string;
    actor: string;
  }): Promise<{ revocation: SkillRevocationRecord; replayed: boolean }> {
    const reasonCode = input.reasonCode.trim();
    if (input.actor.trim() === '' || !identifierPattern.test(reasonCode)) {
      throw new SkillError('invalid_revision', 'revocation reason code is invalid');
    }
    return this.store.revokeRevision({
      tenantId: input.tenantId,
      revisionId: input.revisionId,
      now: this.now(),
      revocation: {
        id: newId('srvk'),
        tenantId: input.tenantId,
        revisionId: input.revisionId,
        reasonCode,
        createdBy: input.actor,
        createdAt: this.now()
      }
    });
  }

  async getRevision(tenantId: string, revisionId: string): Promise<SkillRevisionRecord> {
    const revision = await this.store.getRevision(tenantId, revisionId);
    if (!revision) throw new SkillError('revision_not_found', 'revision not found');
    readSkillExternalSource(revision.externalSource);
    return revision;
  }

  /**
   * The verified entry instruction document: the one read
   * workers and the execution-binding authority share — tenant-owned,
   * resource-proven, digest- and size-verified, stream-limited. v2 requires
   * the artifact port; without it the v2 read fails closed inside the domain
   * rule rather than trusting a bare digest (v1 renders from the manifest).
   */
  async readInstruction(
    tenantId: string,
    revisionId: string,
    options: {
      path?: string;
      signal?: AbortSignal;
      deadlineMs?: number;
      /** B07/V92: sealed pin digests — serve a since-revoked revision's frozen bytes. */
      pinned?: { manifestDigest: string; entryContentDigest: string };
    } = {}
  ): Promise<Awaited<ReturnType<typeof readInstructionDocument>>> {
    const revision = await this.getRevision(tenantId, revisionId);
    return this.instructionDocument(tenantId, revision, options);
  }

  private instructionDocument(
    tenantId: string,
    revision: SkillRevisionRecord,
    options: Parameters<SkillService['readInstruction']>[2] = {}
  ) {
    if (readSkillExternalSource(revision.externalSource)) {
      if (!this.externalPackages)
        throw new SkillError(
          'skill_bytes_missing',
          'External skill requires its original encrypted source reader'
        );
      return readExternalSkillDocument(tenantId, revision, this.externalPackages, options);
    }
    return readInstructionDocument({
      tenantId,
      revision,
      ...(options.path ? { path: options.path } : {}),
      ...(this.artifacts ? { artifacts: this.artifacts } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
      ...(options.pinned ? { pinned: options.pinned } : {})
    });
  }

  listRevisions(tenantId: string, skillId: string): Promise<SkillRevisionRecord[]> {
    return this.store.listRevisions(tenantId, skillId);
  }

  getRevocation(tenantId: string, revisionId: string): Promise<SkillRevocationRecord | null> {
    return this.store.getRevocation(tenantId, revisionId);
  }

  private async mustSkill(tenantId: string, skillId: string): Promise<SkillRecord> {
    const skill = await this.store.getSkill(tenantId, { id: skillId });
    if (!skill) throw new SkillError('skill_not_found', 'skill not found');
    return skill;
  }
}
