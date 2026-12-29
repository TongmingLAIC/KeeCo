import { newEntityId } from '@keeco/ids';
import type { Principal, AppStoreOwner, AppStoreItem, AppStoreVersion } from '@keeco/contracts';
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
  MODEL_DESCRIPTOR_PRODUCER,
  CatalogError,
  type ModelDescriptorRevisionService,
  type ModelDescriptorRevision
} from '@keeco/model-gateway';
export interface ModelPublicationAuthority {
  authorize(
    principal: Principal,
    tenantId: string,
    modelId: string,
    owner: AppStoreOwner
  ): Promise<boolean>;
  ownerAvailable(owner: AppStoreOwner, tenantId: string): Promise<boolean>;
}
function denied(message: string): never {
  throw new AppStoreError('app_store_admission_denied', message);
}
export class ModelPublicationSource {
  private disposed = false;
  constructor(
    private readonly catalog: AppStoreCatalog,
    private readonly descriptors: ModelDescriptorRevisionService,
    private readonly authority: ModelPublicationAuthority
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
    modelId: string,
    owner: AppStoreOwner
  ) {
    this.live();
    if (
      !sameOwner(await this.descriptors.originalOwner(tenantId, modelId), owner) ||
      !(await this.authority.authorize(principal, tenantId, modelId, owner))
    )
      throw new AppStoreError('app_store_forbidden');
  }
  private async facts(tenantId: string, descriptorRevisionId: string, owner: AppStoreOwner) {
    this.live();
    if (!(await this.authority.ownerAvailable(owner, tenantId)))
      denied('原始模型资源所有者不可用。');
    return this.descriptors.resolve(tenantId, descriptorRevisionId, owner);
  }
  private definition(
    facts: ModelDescriptorRevision,
    marker: string,
    visibility: 'owner' | 'public',
    predecessor: string | null,
    head: AppStoreItem['head']
  ): AppStoreSourceInput {
    // Full private configuration stays within the original model domain.
    const artifact = JSON.stringify({
      schemaVersion: 1,
      tenantId: facts.tenantId,
      modelId: facts.modelId,
      descriptorRevisionId: facts.id,
      descriptorDigest: facts.digest,
      publicDescriptor: facts.publicDescriptor
    });
    return {
      schemaVersion: 2,
      sourceClass: 'developer-tool',
      publicationHead: { ...head },
      sourceIdentity: MODEL_DESCRIPTOR_PRODUCER,
      sourceKey: facts.modelId,
      revision: marker,
      predecessor,
      item: {
        kind: 'model',
        name: facts.publicDescriptor.name,
        summary: facts.publicDescriptor.description.slice(0, 2000),
        publisherName: facts.owner.id,
        visibility
      },
      version: {
        label: marker,
        artifactDigest: descriptionDigest(artifact),
        manifest: {
          schemaVersion: 1,
          hosts: ['desktop', 'web'],
          capabilities: facts.publicDescriptor.protocols.map((p) => ({
            key: p.protocol,
            name: p.protocol,
            systemApp: null,
            role: 'external' as const,
            operations: p.gatewayOperations.length ? p.gatewayOperations : ['request']
          })),
          permissions: [],
          configuration: [{ key: 'modelBinding', kind: 'string', required: true }]
        }
      },
      artifact
    };
  }
  async verify(binding: AppStorePublicationBinding) {
    this.live();
    const mapped = await this.catalog.getSource(binding.owner, binding.itemId, binding.versionId);
    if (
      mapped?.sourceClass !== 'developer-tool' ||
      mapped.sourceIdentity !== MODEL_DESCRIPTOR_PRODUCER ||
      !mapped.publicationHead
    )
      return null;
    const intent = JSON.parse(mapped.artifact) as {
      tenantId: string;
      descriptorRevisionId: string;
    };
    const facts = await this.facts(intent.tenantId, intent.descriptorRevisionId, binding.owner);
    const expected = this.definition(
      facts,
      mapped.revision,
      mapped.item.visibility,
      mapped.predecessor,
      mapped.publicationHead
    );
    const { itemId: _item, versionId: _version, ...content } = mapped;
    if (JSON.stringify(expected) !== JSON.stringify(content)) return null;
    const graph = [
      {
        itemId: mapped.itemId,
        versionId: mapped.versionId,
        artifactDigest: expected.version.artifactDigest,
        manifestDigest: appStoreDigest(expected.version.manifest)
      }
    ];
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
      reference: `model-descriptor/${facts.id}`,
      subject: binding.owner,
      sourceIdentity: MODEL_DESCRIPTOR_PRODUCER,
      source: 'developer-tool' as const,
      binding,
      policyVersion: 'model-descriptor-source-v1',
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
      if (mapped?.sourceIdentity !== MODEL_DESCRIPTOR_PRODUCER) continue;
      try {
        if (
          !(await this.verify(
            await publicationBinding(this.catalog, owner, node.itemId, node.versionId)
          ))
        )
          denied('模型来源已不再符合条件。');
      } catch (error) {
        if (error instanceof CatalogError)
          throw new AppStoreError('app_store_admission_denied', error.message);
        throw error;
      }
    }
  }
  private async receipt(owner: AppStoreOwner, mapped: AppStoreSourceRecord, item: AppStoreItem) {
    if (!mapped.publicationHead) denied('发布意图缺少头部栅栏。');
    const revision = mapped.publicationHead.revision + 1;
    const accepted = await this.catalog.getAdmission(owner, item.id, revision);
    if (
      accepted?.evidence.source !== 'developer-tool' ||
      accepted.evidence.sourceIdentity !== MODEL_DESCRIPTOR_PRODUCER ||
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
    modelId: string;
    descriptorRevisionId: string;
    idempotencyKey: string;
    visibility: 'owner' | 'public';
  }): Promise<{ item: AppStoreItem; version: AppStoreVersion }> {
    this.live();
    if (!/^[A-Za-z0-9._:/-]{1,128}$/.test(input.idempotencyKey))
      throw new AppStoreError('app_store_invalid');
    const revision = await this.descriptors.read(input.tenantId, input.descriptorRevisionId);
    if (revision.modelId !== input.modelId) throw new AppStoreError('app_store_invalid');
    await this.authorizeResource(input.principal, input.tenantId, revision.modelId, input.owner);
    // A request marker is not an entity ID. Payload is deliberately excluded so
    // reusing a key for another revision/visibility conflicts instead of republishing.
    const marker = descriptionDigest(
      JSON.stringify([input.owner.kind, input.owner.id, revision.modelId, input.idempotencyKey])
    );
    const found = await this.catalog.findSource(
      input.owner,
      MODEL_DESCRIPTOR_PRODUCER,
      revision.modelId,
      marker
    );
    const retained = found?.source;
    if (retained) {
      const intent = JSON.parse(retained.artifact) as {
        tenantId: string;
        descriptorRevisionId: string;
      };
      if (
        intent.tenantId !== input.tenantId ||
        intent.descriptorRevisionId !== input.descriptorRevisionId ||
        retained.item.visibility !== input.visibility
      )
        throw new AppStoreError('app_store_idempotency_conflict');
      const receipt = await this.receipt(input.owner, retained, found.item);
      if (receipt) return receipt;
      assertSourcePublicationHead(retained, found.item.head);
    }
    const facts = await this.facts(input.tenantId, input.descriptorRevisionId, input.owner);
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
      retained?.publicationHead ?? head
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
