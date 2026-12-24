import { newEntityId } from '@keeco/ids';
import { type AppStoreOwner, type AppStoreItem, type AppStoreVersion } from '@keeco/contracts';
import {
  AppStoreError,
  appStoreDigest,
  publicationBinding,
  sameOwner,
  validatePublicationEvidence,
  type AppStoreCatalog,
  type AppStorePublicationBinding,
  type AppStorePublicationVerifier,
  type AppStoreSourceInput
} from '@keeco/plugin-platform/resources';
import { feishuAppDescription, feishuCalendarReleases } from './calendar-releases.js';

/** The Feishu host verifies the exact published bytes before admitting a calendar source. */
export class FeishuCalendarSource implements AppStorePublicationVerifier {
  readonly sourceKey = feishuAppDescription().sourceKey;
  readonly brandKey = 'feishu';
  private readonly definitions = feishuCalendarReleases();
  private readonly definitionBytes = new Map(
    this.definitions.map((entry) => [JSON.stringify(entry), entry])
  );
  constructor(private readonly catalog: AppStoreCatalog) {}

  async verify(binding: AppStorePublicationBinding) {
    const current = await this.verifiedVersion(binding.owner, binding.itemId, binding.versionId);
    if (!current) return null;
    const { item, version, definition } = current;
    const expectedGraph = [
      {
        itemId: item.id,
        versionId: version.id,
        artifactDigest: definition.version.artifactDigest,
        manifestDigest: appStoreDigest(definition.version.manifest)
      }
    ];
    if (
      JSON.stringify(binding.graph) !== JSON.stringify(expectedGraph) ||
      binding.closureDigest !== appStoreDigest(expectedGraph) ||
      binding.artifactDigest !== definition.version.artifactDigest ||
      binding.manifestDigest !== appStoreDigest(definition.version.manifest)
    )
      return null;
    const now = new Date();
    return {
      reference: `keeco-native-description/${definition.sourceKey}/${definition.revision}`,
      subject: binding.owner,
      sourceIdentity: definition.sourceIdentity,
      source: 'native-infrastructure' as const,
      binding,
      policyVersion: 'native-description-v1',
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      revoked: false,
      containsThirdPartyExecutable: false,
      scan: null
    };
  }

  private async verifiedVersion(owner: AppStoreOwner, itemId: string, versionId: string) {
    const snapshot = await this.catalog.getSourceVersion(owner, itemId, versionId);
    if (!snapshot) return null;
    const { source: mapped, item, version } = snapshot;
    const { itemId: _, versionId: __, ...content } = mapped;
    const definition = this.definitionBytes.get(JSON.stringify(content));
    if (
      !definition ||
      !item ||
      !version ||
      version.revokedAt ||
      !sameOwner(item.owner, owner) ||
      JSON.stringify({
        kind: item.kind,
        name: item.name,
        summary: item.summary,
        publisherName: item.publisherName,
        visibility: item.visibility
      }) !== JSON.stringify(definition.item) ||
      JSON.stringify({
        label: version.label,
        artifactDigest: version.artifactDigest,
        manifest: version.manifest
      }) !== JSON.stringify(definition.version)
    )
      return null;
    return { item, version, definition };
  }
  async ensure(owner: AppStoreOwner) {
    const definition = feishuAppDescription();
    try {
      return await this.initializeOne(owner, definition);
    } catch (error) {
      if (!(error instanceof AppStoreError) || error.code !== 'app_store_source_drift') throw error;
      const current = await this.catalog.findSource(
        owner,
        definition.sourceIdentity,
        definition.sourceKey,
        definition.revision
      );
      if (!current?.source || current.item.head.versionId !== current.source.versionId) throw error;
      return this.initializeOne(owner, definition);
    }
  }

  private async initializeOne(
    owner: AppStoreOwner,
    definition: AppStoreSourceInput
  ): Promise<{ item: AppStoreItem; version: AppStoreVersion }> {
    const existing = await this.catalog.findSource(
      owner,
      definition.sourceIdentity,
      definition.sourceKey,
      definition.revision
    );
    if (
      existing?.item.head.versionId &&
      existing.item.head.versionId !== existing.source?.versionId
    ) {
      const previous = await this.catalog.getSource(
        owner,
        existing.item.id,
        existing.item.head.versionId
      );
      if (!previous) throw new AppStoreError('app_store_source_drift');
      const head = await this.catalog.getVersion(
        owner,
        existing.item.id,
        existing.item.head.versionId
      );
      if (head?.revokedAt) throw new AppStoreError('app_store_version_revoked');
      const admission = await this.catalog.getAdmission(
        owner,
        existing.item.id,
        existing.item.head.revision
      );
      if (
        !admission ||
        admission.evidence.source !== 'native-infrastructure' ||
        admission.evidence.binding.versionId !== existing.item.head.versionId ||
        !(await this.verify(admission.evidence.binding))
      )
        throw new AppStoreError('app_store_source_drift');
      if (previous.revision !== definition.predecessor) {
        // Reserve and publish every missing shipped predecessor in order; the repository
        // continues to enforce head CAS, revocation and immutable source admission.
        const chain: AppStoreSourceInput[] = [];
        let cursor = definition;
        while (cursor.predecessor && cursor.predecessor !== previous.revision) {
          const predecessor = this.definitions.find(
            (entry) =>
              entry.sourceIdentity === definition.sourceIdentity &&
              entry.sourceKey === definition.sourceKey &&
              entry.revision === cursor.predecessor
          );
          if (!predecessor || chain.some((entry) => entry.revision === predecessor.revision))
            throw new AppStoreError('app_store_source_drift');
          chain.unshift(predecessor);
          cursor = predecessor;
        }
        if (cursor.predecessor !== previous.revision)
          throw new AppStoreError('app_store_source_drift');
        for (const predecessor of chain) await this.initializeOne(owner, predecessor);
      }
    }
    const { item, version } = await this.catalog.reserveSource(owner, definition);
    if (version.revokedAt) throw new AppStoreError('app_store_version_revoked');
    if (item.head.versionId === version.id) {
      const accepted = await this.catalog.getAdmission(owner, item.id, item.head.revision);
      if (
        !accepted ||
        accepted.evidence.source !== 'native-infrastructure' ||
        accepted.evidence.binding.itemId !== item.id ||
        accepted.evidence.binding.versionId !== version.id ||
        !(await this.verify(accepted.evidence.binding))
      )
        throw new AppStoreError('app_store_source_drift');
      return { item, version };
    }
    if (item.head.revision > 0 && !item.head.versionId)
      throw new AppStoreError('app_store_unpublished');
    if (item.head.versionId) {
      const previous = await this.catalog.getSource(owner, item.id, item.head.versionId);
      const head = await this.catalog.getVersion(owner, item.id, item.head.versionId);
      if (!head) throw new AppStoreError('app_store_source_drift');
      if (head.revokedAt) throw new AppStoreError('app_store_version_revoked');
      if (!previous || previous.revision !== definition.predecessor)
        throw new AppStoreError('app_store_source_drift');
    }
    const binding = await publicationBinding(this.catalog, owner, item.id, version.id);
    const evidence = await this.verify(binding);
    validatePublicationEvidence(
      evidence,
      binding,
      new Date(),
      version.manifest.systemEssential === true
    );
    try {
      return {
        item: await this.catalog.publishAdmitted(owner, item.id, version.id, item.head.revision, {
          id: newEntityId(),
          acceptedAt: new Date().toISOString(),
          evidence
        }),
        version
      };
    } catch (error) {
      if (!(error instanceof AppStoreError) || error.code !== 'app_store_revision_conflict')
        throw error;
      const current = await this.catalog.getItem(owner, item.id);
      if (current && !current.head.versionId && current.head.revision > 0) {
        const latest = await this.catalog.getVersion(owner, item.id, version.id);
        if (!latest) throw new AppStoreError('app_store_source_drift');
        throw new AppStoreError(
          latest.revokedAt ? 'app_store_version_revoked' : 'app_store_unpublished'
        );
      }
      const accepted = current
        ? await this.catalog.getAdmission(owner, item.id, current.head.revision)
        : null;
      if (
        current?.head.versionId !== version.id ||
        !accepted ||
        accepted.evidence.source !== 'native-infrastructure' ||
        accepted.evidence.binding.itemId !== item.id ||
        accepted.evidence.binding.versionId !== version.id ||
        !(await this.verify(accepted.evidence.binding))
      )
        throw error;
      return { item: current, version };
    }
  }
}
