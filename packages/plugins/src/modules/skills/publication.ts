import { isEntityId, newEntityId } from '@keeco/ids';
import { z } from 'zod';
import {
  appStoreCompositionSchema,
  localizedAssetField,
  type Principal,
  type AppStoreOwner,
  type AppStoreItem,
  type AppStoreVersion
} from '@keeco/contracts';
import {
  AppStoreError,
  appStoreDigest,
  descriptionDigest,
  sameOwner,
  publicationBinding,
  assertSourcePublicationHead,
  validatePublicationEvidence,
  type AppStoreCatalog,
  type AppStoreSourceInput,
  type AppStoreSourceRecord,
  type AppStorePublicationBinding
} from '@keeco/plugin-platform/resources';
import {
  NATIVE_SKILL_PRODUCER,
  SkillError,
  validateNativeSkill,
  type SkillService,
  type SkillPublicationService,
  type SkillCreationEvidence,
  type SkillRecord
} from '@keeco/skills';
export interface SkillPublicationAuthority {
  authorize(principal: Principal, skill: SkillRecord): Promise<boolean>;
  owner(creation: SkillCreationEvidence, skill: SkillRecord): Promise<AppStoreOwner | null>;
}
const nativeSkillCompositionSchema = z
  .strictObject({
    // The existing Session input accepts at most eight distinct skills.
    contains: appStoreCompositionSchema.shape.contains.min(1).max(7)
  })
  .superRefine((value, context) => {
    const keys = value.contains.map((part) => part.key);
    if (keys.includes('primary') || new Set(keys).size !== keys.length)
      context.addIssue({
        code: 'custom',
        message: '组件键必须唯一，且不能替代 primary。'
      });
  });
export type NativeSkillComposition = z.infer<typeof nativeSkillCompositionSchema>;
function denied(message: string): never {
  throw new AppStoreError('app_store_admission_denied', message);
}
/** Explicit authoring producer. Domain bytes/pins stay in Skills; store mappings are
 * the durable publication intent and store admissions are the sole acceptance authority. */
export class SkillPublicationSource {
  private disposed = false;
  constructor(
    private readonly catalog: AppStoreCatalog,
    private readonly skills: SkillService,
    private readonly pins: SkillPublicationService,
    private readonly authority: SkillPublicationAuthority
  ) {}
  dispose() {
    this.disposed = true;
  }
  private live() {
    if (this.disposed) throw new AppStoreError('app_store_unavailable');
  }
  async authorizeResource(
    principal: Principal,
    tenantId: string,
    skillId: string,
    owner: AppStoreOwner
  ) {
    this.live();
    const skill = await this.skills.getSkill(tenantId, { id: skillId });
    if (!skill.creation) denied('原始技能归属未得到证明，需要显式迁移。');
    if (
      (principal.kind !== 'account' && principal.kind !== 'local-owner') ||
      principal.scope.tenantId !== tenantId ||
      !(await this.authority.authorize(principal, skill))
    )
      throw new AppStoreError('app_store_forbidden');
    const actual = await this.authority.owner(skill.creation, skill);
    if (!actual || !sameOwner(actual, owner)) throw new AppStoreError('app_store_forbidden');
    if (
      owner.kind !== 'enterprise' &&
      (principal.kind !== owner.kind ||
        (principal.kind === 'account' ? principal.accountId : principal.ownerId) !== owner.id)
    )
      throw new AppStoreError('app_store_forbidden');
  }
  private async facts(
    tenantId: string,
    revisionId: string,
    owner: AppStoreOwner,
    publicationDigest?: string,
    installed = false
  ) {
    if (!installed) this.live();
    const skills = publicationDigest ? this.skills.readOnly() : this.skills;
    const revision = await skills.getRevision(tenantId, revisionId);
    const skill = await skills.getSkill(tenantId, { id: revision.skillId });
    const creation = skill.creation;
    if (
      !creation ||
      creation.schemaVersion !== 1 ||
      creation.producer !== NATIVE_SKILL_PRODUCER ||
      creation.scope.tenantId !== tenantId ||
      creation.scope.userId !== skill.createdBy ||
      skill.status !== 'active'
    )
      denied('需要有效的技能及原始创建证明。');
    const actual = await this.authority.owner(creation, skill);
    if (!actual || !sameOwner(actual, owner)) denied('原始来源归属不可用。');
    const ancestors = (await skills.listRevisions(tenantId, skill.id))
      .filter((r) => r.revisionNumber <= revision.revisionNumber)
      .sort((a, b) => a.revisionNumber - b.revisionNumber);
    if (ancestors.length !== revision.revisionNumber) denied('技能修订谱系不完整。');
    let predecessor: string | null = null;
    for (const [index, row] of ancestors.entries()) {
      const proof = row.nativeBuild;
      if (
        !proof ||
        proof.schemaVersion !== 1 ||
        proof.producer !== NATIVE_SKILL_PRODUCER ||
        proof.validator !== 'inline-instruction-v1' ||
        proof.skillId !== skill.id ||
        proof.revisionId !== row.id ||
        proof.scope.tenantId !== tenantId ||
        proof.scope.userId !== row.createdBy ||
        proof.predecessorRevisionId !== predecessor ||
        row.revisionNumber !== index + 1 ||
        row.status !== 'ready' ||
        !row.manifest
      )
        denied('导入、派生或未经验证的谱系需要来源验证。');
      const canonical = validateNativeSkill(
        row.manifest as Parameters<typeof validateNativeSkill>[0]
      );
      if (
        canonical.digest !== row.manifestDigest ||
        proof.manifestDigest !== canonical.digest ||
        proof.entryContentDigest !== canonical.entry.contentDigest ||
        proof.sourceDigest !== row.sourceDigest ||
        row.sourceDigest !== canonical.entry.contentDigest ||
        (index === 0 && creation.initialManifestDigest !== canonical.digest)
      )
        denied('原生内容与构建绑定无效。');
      if (
        proof.author.kind !== creation.creator.kind ||
        !isEntityId(proof.author.id) ||
        (index === 0 && !sameOwner(proof.author, creation.creator))
      )
        denied('缺少原生作者身份。');
      predecessor = row.id;
    }
    const canonical = validateNativeSkill(
      revision.manifest as Parameters<typeof validateNativeSkill>[0]
    );
    const pin = publicationDigest
      ? await this.pins.resolveReadOnly(tenantId, publicationDigest)
      : await this.pins.capture(tenantId, revisionId);
    if (
      pin.revisionId !== revisionId ||
      pin.skillId !== skill.id ||
      pin.sourceDigest !== revision.sourceDigest
    )
      denied('技能发布标识与其来源不一致。');
    if (!installed) this.live();
    // Instruction text stays behind the domain pin. All other declarations and
    // the full verified closure are bound; unsupported closures were refused above.
    const { instructionTemplate: _bytes, ...declarations } = canonical.manifest;
    return {
      skill,
      revision,
      creation,
      pin,
      declarations,
      closure: [canonical.entry],
      ancestry: ancestors.map((r) => r.nativeBuild!)
    };
  }
  private definition(
    facts: Awaited<ReturnType<SkillPublicationSource['facts']>>,
    marker: string,
    visibility: 'owner' | 'public',
    predecessor: string | null,
    head: AppStoreItem['head'],
    composition?: NativeSkillComposition
  ): AppStoreSourceInput {
    const artifact = JSON.stringify({
      schemaVersion: 1,
      tenantId: facts.skill.tenantId,
      skillId: facts.skill.id,
      revisionId: facts.revision.id,
      pin: facts.pin,
      creation: facts.creation,
      ancestry: facts.ancestry,
      declarations: facts.declarations,
      closure: facts.closure,
      ...(composition ? { composition } : {})
    });
    return {
      schemaVersion: 2,
      sourceClass: 'developer-tool',
      publicationHead: { ...head },
      sourceIdentity: NATIVE_SKILL_PRODUCER,
      sourceKey: facts.skill.id,
      revision: marker,
      predecessor,
      item: {
        kind: 'skill',
        name: localizedAssetField(facts.declarations, 'name', 'zh-CN', facts.skill.key),
        summary: localizedAssetField(facts.declarations, 'description', 'zh-CN', ''),
        publisherName: facts.creation.creator.id,
        visibility
      },
      version: {
        label: marker,
        artifactDigest: descriptionDigest(artifact),
        manifest: composition
          ? {
              schemaVersion: 2,
              hosts: ['desktop'],
              capabilities: [],
              permissions: [],
              application: { position: 'standalone', display: 'application', domains: [] },
              composition: appStoreCompositionSchema.parse({
                type: 'app-composition-v1',
                provides: [
                  {
                    key: 'primary',
                    kind: 'skill',
                    locator: { kind: 'export', symbol: 'native-skill' }
                  }
                ],
                contains: composition.contains,
                requires: [],
                uses: [],
                entrypoints: ['primary', ...composition.contains.map((part) => part.key)].map(
                  (key) => ({ key, componentKey: key, action: 'use-in-session' })
                )
              })
            }
          : { schemaVersion: 1, hosts: ['desktop', 'web'], capabilities: [], permissions: [] }
      },
      artifact
    };
  }
  async verify(binding: AppStorePublicationBinding) {
    this.live();
    const mapped = await this.catalog.getSource(binding.owner, binding.itemId, binding.versionId);
    if (
      mapped?.sourceClass !== 'developer-tool' ||
      mapped.sourceIdentity !== NATIVE_SKILL_PRODUCER ||
      !mapped.publicationHead
    )
      return null;
    const intent = JSON.parse(mapped.artifact) as {
      tenantId: string;
      revisionId: string;
      pin?: { revisionDigest?: string };
      composition?: unknown;
    };
    if (!intent.pin?.revisionDigest) denied('缺少技能发布固定信息。');
    const facts = await this.facts(
      intent.tenantId,
      intent.revisionId,
      binding.owner,
      intent.pin.revisionDigest
    );
    const expected = this.definition(
      facts,
      mapped.revision,
      mapped.item.visibility,
      mapped.predecessor,
      mapped.publicationHead,
      intent.composition === undefined
        ? undefined
        : nativeSkillCompositionSchema.parse(intent.composition)
    );
    const { itemId: _item, versionId: _version, ...content } = mapped;
    if (JSON.stringify(expected) !== JSON.stringify(content)) return null;
    if (expected.version.manifest.schemaVersion === 2) {
      for (const part of expected.version.manifest.composition.contains) {
        const version = await this.catalog.getVersion(binding.owner, part.itemId, part.versionId);
        if (!version || version.manifest.schemaVersion !== 1)
          denied('此原生生产者需要经过验证的单一技能组件。');
        await this.resolvePublished(binding.owner, part.itemId, part.versionId, this.skills);
      }
    }
    const graph = (
      await publicationBinding(this.catalog, binding.owner, binding.itemId, binding.versionId)
    ).graph;
    if (
      JSON.stringify(graph) !== JSON.stringify(binding.graph) ||
      binding.closureDigest !== appStoreDigest(graph) ||
      binding.artifactDigest !== expected.version.artifactDigest ||
      binding.manifestDigest !== appStoreDigest(expected.version.manifest)
    )
      return null;
    const now = new Date();
    this.live();
    return {
      reference: `skill-revision/${facts.revision.id}`,
      subject: binding.owner,
      sourceIdentity: NATIVE_SKILL_PRODUCER,
      source: 'developer-tool' as const,
      binding,
      policyVersion: 'native-skill-source-v1',
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60000).toISOString(),
      revoked: false,
      containsThirdPartyExecutable: false,
      scan: null
    };
  }
  async revalidate(_owner: AppStoreOwner, graph: readonly { itemId: string; versionId: string }[]) {
    this.live();
    for (const node of graph) {
      const owner = await this.catalog.getSourceOwner(node.itemId);
      if (!owner) continue;
      const mapped = await this.catalog.getSource(owner, node.itemId, node.versionId);
      if (mapped?.sourceIdentity !== NATIVE_SKILL_PRODUCER) continue;
      try {
        if (
          !(await this.verify(
            await publicationBinding(this.catalog, owner, node.itemId, node.versionId)
          ))
        )
          denied('技能来源已不再符合条件。');
      } catch (error) {
        if (error instanceof SkillError)
          throw new AppStoreError('app_store_admission_denied', error.message);
        throw error;
      }
    }
  }
  /** Original candidate pins identify domain revisions; this verifies an explicit
   * store reference without selecting a publication head or granting execution. */
  async verifyDependency(
    owner: AppStoreOwner,
    pin: { tenantId: string; revisionId: string; revisionDigest: string },
    reference: { itemId: string; versionId: string }
  ): Promise<void> {
    return this.checkDependency(owner, pin, reference, false);
  }

  /** Exact source validation for a trusted installed consumer. Publication
   * availability is not execution authority; current source revocation still applies. */
  async verifyInstalledDependency(
    owner: AppStoreOwner,
    pin: { tenantId: string; revisionId: string; revisionDigest: string },
    reference: { itemId: string; versionId: string }
  ): Promise<void> {
    return this.checkDependency(owner, pin, reference, true);
  }

  private async checkDependency(
    owner: AppStoreOwner,
    pin: { tenantId: string; revisionId: string; revisionDigest: string },
    reference: { itemId: string; versionId: string },
    installed: boolean
  ): Promise<void> {
    if (!installed) {
      const item = await this.catalog.getItem(owner, reference.itemId);
      if (!item?.head.versionId) throw new AppStoreError('app_store_unpublished');
    }
    const version = await this.catalog.getVersion(owner, reference.itemId, reference.versionId);
    if (version?.manifest.schemaVersion !== 1)
      denied('单个候选技能固定信息需要经过验证的单一技能发布。');
    const reading = installed
      ? this.resolveInstalled(owner, reference.itemId, reference.versionId, this.skills)
      : this.resolvePublished(owner, reference.itemId, reference.versionId, this.skills);
    const facts = await reading.catch((error: unknown) => {
      if (error instanceof SkillError)
        throw new AppStoreError('app_store_admission_denied', '所需的技能不可用或已被撤销。');
      throw error;
    });
    if (
      facts.tenantId !== pin.tenantId ||
      facts.revisionId !== pin.revisionId ||
      facts.publicationDigest !== pin.revisionDigest
    )
      denied('商店技能引用与已准入的候选固定信息不一致。');
  }

  /** Publication eligibility is checked only while preparing a new installation. */
  async resolvePublished(
    owner: AppStoreOwner,
    itemId: string,
    versionId: string,
    service: SkillService
  ) {
    this.live();
    if (!(await this.catalog.isVersionPublished(owner, itemId, versionId)))
      throw new AppStoreError('app_store_unpublished');
    const binding = await publicationBinding(this.catalog, owner, itemId, versionId);
    if (!(await this.verify(binding))) denied('原生技能发布未通过验证。');
    const facts = await this.resolveInstalled(owner, itemId, versionId, service);
    this.live();
    return facts;
  }
  /** Trusted installation adapter only; this does not admit an uninstalled skill. */
  async resolveInstalled(
    owner: AppStoreOwner,
    itemId: string,
    versionId: string,
    service: SkillService
  ) {
    if (service !== this.skills) throw new AppStoreError('app_store_host_unavailable');
    const sourceOwner = await this.catalog.getSourceOwner(itemId);
    if (!sourceOwner || !sameOwner(sourceOwner, owner))
      throw new AppStoreError('app_store_forbidden');
    const version = await this.catalog.getVersion(sourceOwner, itemId, versionId);
    const mapped = await this.catalog.getSource(sourceOwner, itemId, versionId);
    if (!version || version.revokedAt) throw new AppStoreError('app_store_version_revoked');
    if (
      mapped?.sourceIdentity !== NATIVE_SKILL_PRODUCER ||
      mapped.sourceClass !== 'developer-tool' ||
      mapped.itemId !== itemId ||
      mapped.versionId !== versionId ||
      !mapped.publicationHead ||
      descriptionDigest(mapped.artifact) !== version.artifactDigest
    )
      denied('已安装技能来源与其不可变固定信息不一致。');
    const intent = JSON.parse(mapped.artifact) as {
      tenantId: string;
      revisionId: string;
      pin: { revisionDigest: string };
      composition?: unknown;
    };
    const facts = await this.facts(
      intent.tenantId,
      intent.revisionId,
      owner,
      intent.pin.revisionDigest,
      true
    );
    const expected = this.definition(
      facts,
      mapped.revision,
      mapped.item.visibility,
      mapped.predecessor,
      mapped.publicationHead,
      intent.composition === undefined
        ? undefined
        : nativeSkillCompositionSchema.parse(intent.composition)
    );
    const { itemId: _item, versionId: _version, ...content } = mapped;
    if (
      JSON.stringify(expected) !== JSON.stringify(content) ||
      version.label !== expected.version.label ||
      version.artifactDigest !== expected.version.artifactDigest ||
      appStoreDigest(version.manifest) !== appStoreDigest(expected.version.manifest)
    )
      denied('已安装技能声明与其不可变固定信息不一致。');
    const bytes = await service.readOnly().readInstruction(intent.tenantId, facts.revision.id);
    if (
      bytes.manifestDigest !== facts.pin.manifestDigest ||
      bytes.entry.contentDigest !== facts.pin.entryContentDigest
    )
      denied('已安装技能内容与其不可变固定信息不一致。');
    return {
      tenantId: intent.tenantId,
      skillId: facts.skill.id,
      revisionId: facts.revision.id,
      revisionSourceDigest: facts.pin.sourceDigest,
      manifestDigest: facts.pin.manifestDigest,
      entryContentDigest: facts.pin.entryContentDigest,
      publicationDigest: facts.pin.revisionDigest,
      artifactDigest: version.artifactDigest
    };
  }
  private async receipt(owner: AppStoreOwner, mapped: AppStoreSourceRecord, item: AppStoreItem) {
    if (!mapped.publicationHead) denied('发布意图缺少头部栅栏。');
    const revision = mapped.publicationHead.revision + 1;
    const accepted = await this.catalog.getAdmission(owner, item.id, revision);
    if (
      accepted?.evidence.source !== 'developer-tool' ||
      accepted.evidence.sourceIdentity !== NATIVE_SKILL_PRODUCER ||
      accepted.evidence.binding.versionId !== mapped.versionId
    )
      return null;
    const version = await this.catalog.getVersion(owner, item.id, mapped.versionId);
    if (!version) denied('缺少已接受的发布版本。');
    return {
      item: { ...item, ...mapped.item, head: { versionId: version.id, revision } },
      version: { ...version, revokedAt: null }
    };
  }
  async publish(input: {
    principal: Principal;
    owner: AppStoreOwner;
    tenantId: string;
    revisionId: string;
    idempotencyKey: string;
    visibility: 'owner' | 'public';
    composition?: NativeSkillComposition;
  }): Promise<{ item: AppStoreItem; version: AppStoreVersion }> {
    this.live();
    const parsed =
      input.composition === undefined
        ? undefined
        : nativeSkillCompositionSchema.safeParse(input.composition);
    if (parsed && !parsed.success) throw new AppStoreError('app_store_invalid');
    const composition = parsed?.data;
    if (!/^[A-Za-z0-9._:/-]{1,128}$/.test(input.idempotencyKey))
      throw new AppStoreError('app_store_invalid');
    const revision = await this.skills.getRevision(input.tenantId, input.revisionId);
    await this.authorizeResource(input.principal, input.tenantId, revision.skillId, input.owner);
    // A request marker is not an entity ID. Payload is deliberately excluded so
    // reusing a key for another revision/visibility conflicts instead of republishing.
    const marker = descriptionDigest(
      JSON.stringify([input.owner.kind, input.owner.id, revision.skillId, input.idempotencyKey])
    );
    const found = await this.catalog.findSource(
      input.owner,
      NATIVE_SKILL_PRODUCER,
      revision.skillId,
      marker
    );
    const retained = found?.source;
    if (retained) {
      const intent = JSON.parse(retained.artifact) as {
        tenantId: string;
        revisionId: string;
        composition?: NativeSkillComposition;
      };
      if (
        intent.tenantId !== input.tenantId ||
        intent.revisionId !== input.revisionId ||
        retained.item.visibility !== input.visibility ||
        JSON.stringify(intent.composition) !== JSON.stringify(composition)
      )
        throw new AppStoreError('app_store_idempotency_conflict');
      const receipt = await this.receipt(input.owner, retained, found.item);
      if (receipt) return receipt;
      assertSourcePublicationHead(retained, found.item.head);
    }
    const facts = await this.facts(input.tenantId, input.revisionId, input.owner);
    const head = found?.item.head ?? { versionId: null, revision: 0 };
    const previous =
      head.versionId && found
        ? await this.catalog.getSource(input.owner, found.item.id, head.versionId)
        : null;
    const definition = this.definition(
      facts,
      marker,
      input.visibility,
      retained ? retained.predecessor : (previous?.revision ?? null),
      retained?.publicationHead ?? head,
      composition
    );
    this.live();
    const reserved = await this.catalog.reserveSource(input.owner, definition);
    const accepted = await this.receipt(input.owner, reserved.source, reserved.item);
    if (accepted) return accepted;
    assertSourcePublicationHead(reserved.source, reserved.item.head);
    const binding = await publicationBinding(
      this.catalog,
      input.owner,
      reserved.item.id,
      reserved.version.id
    );
    const evidence = await this.verify(binding);
    validatePublicationEvidence(evidence, binding, new Date(), false);
    this.live();
    try {
      return {
        item: await this.catalog.publishAdmitted(
          input.owner,
          reserved.item.id,
          reserved.version.id,
          definition.publicationHead!.revision,
          { id: newEntityId(), acceptedAt: new Date().toISOString(), evidence },
          true
        ),
        version: reserved.version
      };
    } catch (error) {
      if (!(error instanceof AppStoreError) || error.code !== 'app_store_revision_conflict')
        throw error;
      const latest = await this.catalog.getItem(input.owner, reserved.item.id);
      const replay = latest ? await this.receipt(input.owner, reserved.source, latest) : null;
      if (replay) return replay;
      throw error;
    }
  }
}
