import { PUBLIC_SKILL_SOURCE, type PublicSkillSource } from './public-skill-source.js';
import {
  documentAssetLocalization,
  localizedAsset,
  mergeAssetLocalization
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { parseZip, readPartBytes } from '@keeco/zip/node';
import { nodeZipHost } from '@keeco/zip/node';
import { readSkillLocalization } from '@keeco/imports';
import { SkillError, type SkillRevisionRecord } from './types.js';
import {
  MAX_SKILL_ASSETS,
  MAX_SKILL_ASSET_BYTES,
  MAX_SKILL_ENTRY_BYTES,
  MAX_SKILL_REFERENCE_BYTES,
  SKILL_ENTRY_PATH,
  canonicalSkillManifest,
  type SkillManifest,
  type SkillAssetEntry
} from './manifest.js';
import {
  HUB_COMMUNITY_FILE_MAX_BYTES,
  HUB_COMMUNITY_MAX_ENTRIES,
  HUB_COMMUNITY_PACKAGE_MAX_BYTES,
  SkillHubError,
  hubArchiveDigest,
  hubRemoteAssetIdPattern,
  type HubAcquisitionRecord,
  type HubFilesystemView,
  type HubInspectionFinding,
  type HubPackageFile,
  type HubPackageInspection,
  type HubSkillUseFacts,
  type HubSkillUseKind
} from './hub-contracts.js';
import { sanitizeHubUrl, type HubPackageDownload, type SkillHubClient } from './hub-client.js';
import {
  communityI18n,
  hubCompatibility,
  hubVersionIsNewer,
  hubVersionPattern,
  parseCommunitySkill,
  type HubTarget
} from './hub-converter.js';
import type { HubUseFactFilter, SkillHubStore } from './hub-store.js';
import type { SkillService } from './service.js';
import type { SkillPublicationService } from './publication.js';

export const HUB_INSPECTION_VERSION = 1;
export const HUB_SKILL_KEY_PREFIX = 'linkee.';

const systemNames: Record<HubTarget['operatingSystem'], string> = {
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux',
  android: 'Android',
  ios: 'iOS'
};

const INSTRUCTIONS_ONLY = 'instructions_only';

function instructionsOnly(record: HubAcquisitionRecord) {
  return record.findings.some((finding) => finding.code === INSTRUCTIONS_ONLY);
}

type ReviewPackage = {
  filesystem: HubFilesystemView;
  download: HubPackageDownload;
  restriction?: HubInspectionFinding | undefined;
};

function inspectForInstall({ filesystem, download, restriction }: ReviewPackage) {
  const inspection = inspectHubPackage(download.bytes, filesystem);
  if (!restriction || !inspection.installable) return inspection;
  const { metadata } = parseCommunitySkill(inspection.entry.bytes);
  if ('compatibility' in metadata || 'allowed-tools' in metadata)
    throw new SkillHubError(
      'hub_incompatible_platform',
      'The skill instructions have their own runtime requirements.'
    );
  // Inspect the entire archive before limiting both the reviewed manifest and publication.
  return {
    ...inspection,
    files: [inspection.entry],
    findings: [...inspection.findings, restriction]
  };
}

/**
 * Minimal artifact write port; the real ArtifactService satisfies it
 * structurally so the skills package never gains a hard artifacts dependency.
 * Bytes always land in the artifacts plane first — a revision manifest may
 * only reference digests the tenant already holds.
 */
export interface HubArtifactSink {
  remove(tenantId: string, id: string): Promise<unknown>;
  put(input: {
    tenantId: string;
    name: string;
    mediaType: string;
    content: AsyncIterable<Uint8Array>;
    createdBy: string;
    idempotencyKey?: string;
    expectedDigest?: string;
  }): Promise<{
    record: {
      id: string;
      /** Mirrors ArtifactRecord: null only on the record type's lifecycle; a
       *  completed put verified the bytes against `expectedDigest` (it throws
       *  artifact_digest_mismatch otherwise), which is the guarantee callers
       *  here rely on — the manifest digests come from hub inspection. */
      digest: string | null;
      sizeBytes: number;
    };
    replayed: boolean;
  }>;
}

export interface HubAcquisitionPreviewInput {
  tenantId: string;
  actorUserId: string;
  sourceKey: string;
  remoteAssetId: string;
  version: string;
}

export interface HubAcquisitionPreview {
  record: HubAcquisitionRecord;
  entryHead: string | null;
  files: Array<{ path: string; kind: HubPackageFile['kind']; sizeBytes: number; digest: string }>;
  alreadyInstalled: HubAcquisitionRecord | null;
}

export interface HubAcquisitionConfirmInput {
  tenantId: string;
  actorUserId: string;
  /** Exactly one of id/token identifies the previewed acquisition. */
  acquisitionId?: string | undefined;
  token?: string | undefined;
}

export interface HubUseRecordInput {
  tenantId: string;
  principalUserId: string;
  sessionId?: string | null;
  inputId?: string | null;
  runId?: string | null;
  callId?: string | null;
  skillId: string;
  revisionId?: string | null;
  publicationDigest?: string | null;
  entryContentDigest?: string | null;
  referenceDigests?: string[];
  useKind: HubSkillUseKind;
  dedupeKey: string;
}

function assetKind(path: string): Pick<SkillAssetEntry, 'kind' | 'mediaType'> | null {
  if (path.endsWith('.md')) return { kind: 'reference', mediaType: 'text/markdown' };
  if (path.endsWith('.json')) return { kind: 'reference', mediaType: 'application/json' };
  if (path.endsWith('.txt') || path.endsWith('.yaml') || path.endsWith('.yml'))
    return { kind: 'reference', mediaType: 'text/plain' };
  if (path.endsWith('.py')) return { kind: 'code', mediaType: 'text/x-python' };
  if (path.endsWith('.sh')) return { kind: 'code', mediaType: 'text/x-shellscript' };
  if (path.endsWith('.js') || path.endsWith('.mjs'))
    return { kind: 'code', mediaType: 'text/javascript' };
  if (path.endsWith('.ts')) return { kind: 'code', mediaType: 'text/x-typescript' };
  if (path.endsWith('.go')) return { kind: 'code', mediaType: 'text/x-go' };
  if (path.endsWith('.sql')) return { kind: 'code', mediaType: 'text/x-sql' };
  return null;
}

function manifestOf(files: readonly HubPackageFile[]): SkillManifest {
  return {
    ...readSkillLocalization(
      new TextDecoder().decode(files.find((file) => file.path === SKILL_ENTRY_PATH)?.bytes)
    ),
    entry: SKILL_ENTRY_PATH,
    assets: files.map((file) => ({
      path: file.path,
      kind: file.kind,
      mediaType: file.mediaType,
      contentDigest: file.digest,
      sizeBytes: file.bytes.length
    })),
    inputSchemaDigest: emptyObjectDigest(),
    outputSchemaDigest: emptyObjectDigest(),
    operations: ['execute']
  };
}

function emptyObjectDigest(): string {
  return hubArchiveDigest(new TextEncoder().encode('{}'));
}

/**
 * Two-phase (preview → confirm) acquisition of a hub skill package.
 *
 * Preview downloads the exact requested version, verifies it against the
 * hub-declared digest/size/version, inspects the ZIP for safety, and persists
 * the findings plus a server-minted token. Confirm re-verifies the bytes
 * (same remote version with different bytes is a source conflict, never a
 * silent overwrite), imports every file into the artifacts plane, publishes
 * an immutable local revision, and seals a publication — leaving an
 * "installed" receipt that crash recovery can re-read instead of guessing.
 * Nothing executes during acquisition: scripts are saved as code assets, and
 * skill text never grants itself tool, file, or network permission.
 */
export class SkillHubAcquisitionService {
  constructor(
    private readonly client: SkillHubClient,
    private readonly skills: SkillService,
    /** Package byte sink; null = acquisition refuses (no artifact plane),
     *  while use-fact recording keeps working — it never stores bytes. */
    private readonly artifacts: HubArtifactSink | null,
    private readonly publications: SkillPublicationService,
    private readonly store: SkillHubStore,
    private readonly options: { now?: () => Date; target?: HubTarget } = {}
  ) {}

  private now(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  private reviewCompatibility(
    filesystem: HubFilesystemView,
    offerInstructions: boolean
  ): HubInspectionFinding | undefined {
    const { target } = this.options;
    const { compatibility } = filesystem;
    if (!target || !compatibility || hubCompatibility(compatibility, target) !== 'incompatible')
      return;
    const { operatingSystems, clientTypes } = compatibility;
    if (
      offerInstructions &&
      target.clientType === 'desktop' &&
      filesystem.sourceKey === 'community' &&
      filesystem.download.kind === 'archive' &&
      filesystem.download.digest &&
      (!clientTypes?.length || clientTypes.includes(target.clientType)) &&
      operatingSystems?.length &&
      !operatingSystems.includes(target.operatingSystem)
    ) {
      const supported = operatingSystems.map((os) => systemNames[os]).join(' / ');
      const current = systemNames[target.operatingSystem];
      return {
        code: INSTRUCTIONS_ONLY,
        severity: 'warning',
        message: `The package targets ${supported}. On ${current} only SKILL.md can be installed. Scripts and other files will be excluded.`,
        details: { current, supported }
      };
    }
    const list = new Intl.ListFormat('en');
    const current = `${systemNames[target.operatingSystem]} (${target.clientType})`;
    const message = [
      `This skill version does not support ${current}.`,
      operatingSystems?.length &&
        `Supported operating systems are ${list.format(operatingSystems.map((os) => systemNames[os]))}.`,
      clientTypes?.length && `Supported clients are ${list.format(clientTypes)}.`
    ]
      .filter(Boolean)
      .join(' ');
    throw new SkillHubError('hub_incompatible_platform', message, {
      platform: { target, compatibility }
    });
  }

  async uninstall(tenantId: string, skillId: string): Promise<void> {
    if (!(await this.store.findInstalledByLocalSkill(tenantId, skillId)))
      throw new SkillHubError('hub_not_found', 'Installed community skill was not found.');
    // Preserve immutable revisions and audit facts; live authorization rejects archived skills.
    await this.skills.archiveSkill(tenantId, skillId);
  }

  async checkUpdates(tenantId: string) {
    const seen = new Set<string>();
    const entries = (await this.listInstalled(tenantId)).filter(({ record, skill }) => {
      if (!skill || skill.status !== 'active' || seen.has(skill.id)) return false;
      seen.add(skill.id);
      return Boolean(record.actualVersion);
    });
    const results = [];
    let publicReader: ReturnType<PublicSkillSource['packageReader']> | undefined;
    for (const { record, skill } of entries) {
      try {
        if (record.sourceKey === PUBLIC_SKILL_SOURCE) {
          publicReader ??= this.client.publicSkills.packageReader();
          const { filesystem } = await publicReader(record.remoteAssetId);
          results.push({
            skillId: skill!.id,
            sourceKey: record.sourceKey,
            remoteAssetId: record.remoteAssetId,
            installedVersion: record.actualVersion,
            latestVersion: filesystem.version,
            updateAvailable: filesystem.version !== record.actualVersion,
            status: 'checked' as const
          });
          continue;
        }
        const detail = await this.client.detail(record.sourceKey, record.remoteAssetId);
        const latest = detail.latestVersion;
        const available = Boolean(
          !detail.stale &&
          latest &&
          record.actualVersion &&
          detail.versions.some((v) => v.version === latest && v.packageAvailable) &&
          hubVersionIsNewer(latest, record.actualVersion) &&
          (!this.options.target ||
            hubCompatibility(detail.compatibility, this.options.target) !== 'incompatible')
        );
        results.push({
          skillId: skill!.id,
          sourceKey: record.sourceKey,
          remoteAssetId: record.remoteAssetId,
          installedVersion: record.actualVersion,
          latestVersion: latest ?? null,
          updateAvailable: available,
          status: detail.stale ? ('unavailable' as const) : ('checked' as const)
        });
      } catch {
        results.push({
          skillId: skill!.id,
          sourceKey: record.sourceKey,
          remoteAssetId: record.remoteAssetId,
          installedVersion: record.actualVersion,
          latestVersion: null,
          updateAvailable: false,
          status: 'unavailable' as const
        });
      }
    }
    return results;
  }

  private newToken(): string {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
  }

  // -------------------------------------------------------------------------
  // Preview
  // -------------------------------------------------------------------------

  private async readPackage(
    sourceKey: string,
    remoteAssetId: string,
    version: string,
    publicReader?: ReturnType<PublicSkillSource['packageReader']>,
    offerInstructions = false
  ): Promise<ReviewPackage> {
    if (sourceKey === PUBLIC_SKILL_SOURCE)
      return (publicReader ?? this.client.publicSkills.packageReader())(remoteAssetId, version);
    const filesystem = await this.client.filesystem(sourceKey, remoteAssetId, version);
    if (filesystem.stale)
      throw new SkillHubError('hub_unreachable', 'A fresh hub filesystem declaration is required.');
    if (filesystem.version !== version)
      throw new SkillHubError('hub_source_conflict', 'The hub returned a different skill version.');
    const restriction = this.reviewCompatibility(filesystem, offerInstructions);
    const download = await this.client.packageArchive(sourceKey, remoteAssetId, version);
    this.client.verifyDeclared(download, filesystem);
    return { filesystem, download, restriction };
  }

  async previewPublic(input: {
    tenantId: string;
    actorUserId: string;
    url: string;
    version?: string | undefined;
    entry?: string | undefined;
  }) {
    if (!this.artifacts)
      throw new SkillHubError('hub_artifact_unavailable', 'Artifact storage is unavailable.');
    const url = URL.parse(input.url);
    if (
      url?.pathname === '/api/skills/package' &&
      this.client
        .listSources()
        .some(
          (source) => source.key === 'community' && URL.parse(source.origin)?.origin === url.origin
        )
    ) {
      const remoteAssetId = url.searchParams.get('id');
      const version = url.searchParams.get('version');
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.port ||
        input.url !== url.href ||
        input.url.includes('#') ||
        url.searchParams.size !== 2 ||
        !remoteAssetId ||
        !hubRemoteAssetIdPattern.test(remoteAssetId) ||
        !version ||
        version.length > 128 ||
        !hubVersionPattern.test(version) ||
        (input.version !== undefined && input.version !== version) ||
        input.entry !== undefined
      )
        throw new SkillHubError(
          'hub_invalid_request',
          'Use a community package link with only a skill ID and a release version.'
        );
      const pkg = await this.readPackage('community', remoteAssetId, version, undefined, true);
      return [
        await this.previewPackage({ ...input, sourceKey: 'community', remoteAssetId, version }, pkg)
      ];
    }
    const source = await this.client.publicSkills.discover(input.url, input.version);
    const choices = source.candidates.filter((c) => !input.entry || c.entry === input.entry);
    if (!choices.length || choices.length > 32)
      throw new SkillHubError('hub_invalid_request', 'Choose a skill entry from this source.', {
        cause: source.candidates.map((c) => c.entry)
      });
    const previews = [];
    for (const choice of choices) {
      const pkg = source.packageFor(choice.entry);
      previews.push(await this.previewPackage({ ...input, ...choice }, pkg));
    }
    return previews;
  }

  async preview(input: HubAcquisitionPreviewInput): Promise<HubAcquisitionPreview> {
    if (
      input.sourceKey !== PUBLIC_SKILL_SOURCE &&
      !hubRemoteAssetIdPattern.test(input.remoteAssetId)
    )
      throw new SkillHubError('hub_invalid_request', 'Remote asset id must be a hub UUID v7.');
    if (input.version.trim() === '')
      throw new SkillHubError('hub_invalid_request', 'A concrete version is required.');
    if (!this.artifacts)
      throw new SkillHubError(
        'hub_artifact_unavailable',
        'Artifact storage is not configured; skill acquisition is unavailable.'
      );
    const { filesystem, download } = await this.readPackage(
      input.sourceKey,
      input.remoteAssetId,
      input.version
    );

    return this.previewPackage(input, { filesystem, download });
  }

  private async previewPackage(
    input: HubAcquisitionPreviewInput,
    pkg: ReviewPackage
  ): Promise<HubAcquisitionPreview> {
    const { filesystem, download } = pkg;
    let inspection: HubPackageInspection;
    let entryHead: string | null = null;
    let failure: { code: string; message: string } | null = null;
    try {
      inspection = inspectForInstall(pkg);
      if (
        this.options.target &&
        hubCompatibility(filesystem.compatibility, this.options.target) === 'unknown'
      )
        inspection.findings.push({
          code: 'compatibility_unknown',
          message: 'Platform compatibility has not been fully declared.',
          severity: 'warning'
        });
      entryHead = decodeHead(inspection.entry.bytes);
    } catch (error) {
      if (!(error instanceof SkillHubError)) throw error;
      failure = { code: error.code, message: error.message };
      inspection = {
        files: [],
        entry: {
          path: SKILL_ENTRY_PATH,
          kind: 'instruction',
          mediaType: 'text/markdown',
          bytes: new Uint8Array(),
          digest: hubArchiveDigest(new Uint8Array())
        },
        // No archive resolved far enough to name a real entry path; the
        // placeholder is only ever reported (status 'failed'), never installed.
        entryPath: SKILL_ENTRY_PATH,
        findings: [{ code: error.code, message: error.message, severity: 'blocking' }],
        installable: false,
        inspectionVersion: HUB_INSPECTION_VERSION
      };
    }

    const previewManifestDigest = inspection.installable
      ? canonicalSkillManifest(manifestOf(inspection.files)).digest
      : null;
    const prior = previewManifestDigest
      ? await this.store.findInstalledAcquisition(
          input.tenantId,
          input.sourceKey,
          input.remoteAssetId,
          filesystem.version,
          download.digest,
          previewManifestDigest
        )
      : null;
    let alreadyInstalled: HubAcquisitionRecord | null = null;
    if (prior?.localSkillId && instructionsOnly(prior) === !!pkg.restriction) {
      try {
        const skill = await this.skills.getSkill(input.tenantId, { id: prior.localSkillId });
        if (skill.status === 'active') alreadyInstalled = prior;
      } catch (error) {
        if (!(error instanceof SkillError) || error.code !== 'skill_not_found') throw error;
      }
    }
    const findings = [...inspection.findings];
    if (alreadyInstalled)
      findings.push({
        code: 'already_installed',
        message: 'This exact remote version is already installed locally.',
        severity: 'info'
      });

    const record: HubAcquisitionRecord = {
      id: newEntityId(),
      token: this.newToken(),
      tenantId: input.tenantId,
      actorUserId: input.actorUserId,
      sourceKey: input.sourceKey,
      remoteAssetId: input.remoteAssetId,
      publishSource: filesystem.publishSource,
      requestedVersion: input.version,
      actualVersion: filesystem.version,
      archiveDigest: download.digest,
      declaredDigest: filesystem.download.digest,
      previewManifestDigest,
      manifestDigest: null,
      entryContentDigest: inspection.entry.bytes.length
        ? hubArchiveDigest(inspection.entry.bytes)
        : null,
      sourceKind: filesystem.download.kind,
      sourceUrl: sanitizeHubUrl(filesystem.download.url),
      finalUrl: sanitizeHubUrl(download.finalUrl),
      fetchedAt: this.now().toISOString(),
      inspectionVersion: inspection.inspectionVersion,
      findings,
      status: failure ? 'failed' : 'previewed',
      failure,
      installable: inspection.installable,
      localSkillId: null,
      localRevisionId: null,
      publicationDigest: null,
      createdAt: this.now().toISOString(),
      updatedAt: this.now().toISOString()
    };
    await this.store.insertAcquisition(record);
    return {
      record,
      entryHead,
      files: inspection.files.map((file) => ({
        path: file.path,
        kind: file.kind,
        sizeBytes: file.bytes.length,
        digest: file.digest
      })),
      alreadyInstalled
    };
  }

  // -------------------------------------------------------------------------
  // Confirm
  // -------------------------------------------------------------------------

  async confirmMany(tenantId: string, actorUserId: string, ids: readonly string[]) {
    const records: HubAcquisitionRecord[] = [];
    // Lazily resolve egress so configured-hub confirmations work on hosts without public sources.
    let reader: ReturnType<PublicSkillSource['packageReader']> | undefined;
    for (const acquisitionId of new Set(ids))
      records.push(
        await this.confirm({ tenantId, actorUserId, acquisitionId }, (asset, version) =>
          (reader ??= this.client.publicSkills.packageReader())(asset, version)
        )
      );
    return records;
  }

  async confirm(
    input: HubAcquisitionConfirmInput,
    publicReader?: ReturnType<PublicSkillSource['packageReader']>
  ): Promise<HubAcquisitionRecord> {
    if (!input.acquisitionId && !input.token)
      throw new SkillHubError('hub_invalid_request', 'An acquisition id or token is required.');
    const record = input.acquisitionId
      ? await this.store.getAcquisition(input.tenantId, input.acquisitionId)
      : await this.store.getAcquisitionByToken(input.tenantId, input.token!);
    if (!record)
      throw new SkillHubError('hub_not_found', 'Hub acquisition was not found for this tenant.');
    if (record.tenantId !== input.tenantId || record.actorUserId !== input.actorUserId)
      throw new SkillHubError('hub_not_found', 'Hub acquisition belongs to another actor.');
    if (record.status === 'installed' || record.status === 'linked') return record;
    if (record.status === 'failed' || !record.installable)
      throw new SkillHubError(
        'hub_import_failed',
        record.failure?.message ?? 'This acquisition is not installable.'
      );

    return this.withFingerprintLock(record, async () => {
      const current = await this.store.transitionAcquisition(
        record.tenantId,
        record.id,
        ['previewed', 'confirming'],
        { status: 'confirming', failure: null }
      );
      if (!current) {
        const latest = await this.store.getAcquisition(record.tenantId, record.id);
        if (latest?.status === 'installed' || latest?.status === 'linked') return latest;
        throw new SkillHubError(
          'hub_import_failed',
          latest?.failure?.message ?? 'Acquisition changed. Preview it again.'
        );
      }
      try {
        return await this.importLocked(current, input, publicReader);
      } catch (error) {
        const failure =
          error instanceof SkillHubError
            ? { code: error.code, message: error.message }
            : {
                code: 'hub_import_failed',
                message: 'Hub import failed.'
              };
        await this.store
          .transitionAcquisition(record.tenantId, record.id, ['confirming'], {
            status: error instanceof SkillHubError && error.retriable ? 'previewed' : 'failed',
            failure
          })
          .catch(() => undefined);
        throw error instanceof SkillHubError
          ? error
          : new SkillHubError('hub_import_failed', failure.message, { cause: error });
      }
    });
  }

  private async withFingerprintLock(
    record: HubAcquisitionRecord,
    operation: () => Promise<HubAcquisitionRecord>
  ): Promise<HubAcquisitionRecord> {
    const key = `skill-hub-acquire:${record.tenantId}:${record.sourceKey}:${record.remoteAssetId}`;
    const lockable = this.store as {
      withLock?: <T>(key: string, operation: () => Promise<T>) => Promise<T>;
    };
    if (typeof lockable.withLock === 'function') return lockable.withLock(key, operation);
    return InProcessLocks.run(key, operation);
  }

  private async importLocked(
    record: HubAcquisitionRecord,
    input: HubAcquisitionConfirmInput,
    publicReader?: ReturnType<PublicSkillSource['packageReader']>
  ): Promise<HubAcquisitionRecord> {
    if (!this.artifacts)
      throw new SkillHubError(
        'hub_artifact_unavailable',
        'Artifact storage is not configured; skill installation is unavailable.'
      );
    // Re-download and re-verify: identical remote version with different
    // bytes is a source conflict — refuse, never overwrite the prior install.
    const limited = instructionsOnly(record);
    const pkg = await this.readPackage(
      record.sourceKey,
      record.remoteAssetId,
      record.requestedVersion ?? record.actualVersion!,
      publicReader,
      limited
    );
    const { filesystem, download } = pkg;
    if (limited !== !!pkg.restriction)
      throw new SkillHubError(
        'hub_source_conflict',
        'Platform support changed. Review the package again.'
      );
    if (filesystem.version !== record.actualVersion)
      throw new SkillHubError(
        'hub_source_conflict',
        'The hub version differs from the approved preview.'
      );
    if (hubArchiveDigest(download.bytes) !== record.archiveDigest)
      throw new SkillHubError(
        'hub_source_conflict',
        'The hub served different bytes for the same version; the existing install is untouched.'
      );
    const inspection = inspectForInstall(pkg);
    if (!inspection.installable)
      throw new SkillHubError(
        'hub_asset_bounds_exceeded',
        'The current package is not installable.'
      );
    const previewDigest = canonicalSkillManifest(manifestOf(inspection.files)).digest;
    if (
      !record.previewManifestDigest ||
      previewDigest !== record.previewManifestDigest ||
      inspection.entry.digest !== record.entryContentDigest
    )
      throw new SkillHubError(
        'hub_source_conflict',
        'The package entry or file manifest differs from the approved preview.'
      );

    // Same tenant/source/version/digest confirms reuse the existing local
    // revision instead of publishing a duplicate.
    const prior = await this.store.findInstalledAcquisition(
      record.tenantId,
      record.sourceKey,
      record.remoteAssetId,
      record.actualVersion!,
      record.archiveDigest,
      previewDigest
    );
    if (prior?.localSkillId && prior.localRevisionId && instructionsOnly(prior) === limited) {
      const reused = await this.linkExisting(record, prior);
      if (reused) return reused;
    }

    const entry = inspection.entry;
    const parsed = parseCommunitySkill(entry.bytes);
    const packageMetadata =
      filesystem.metadata && typeof filesystem.metadata === 'object'
        ? (filesystem.metadata as Record<string, unknown>)
        : {};
    const packageI18n = communityI18n(packageMetadata['i18n']);
    const display = mergeAssetLocalization(documentAssetLocalization(parsed.metadata), {
      ...documentAssetLocalization(packageMetadata),
      ...(packageI18n ? { i18n: packageI18n } : {})
    });
    const presentation = localizedAsset(display, packageI18n?.defaultLocale ?? 'zh-CN');
    const skillKey =
      record.sourceKey === PUBLIC_SKILL_SOURCE
        ? `${HUB_SKILL_KEY_PREFIX}public.${hubArchiveDigest(new TextEncoder().encode(record.remoteAssetId)).slice(7)}`
        : `${HUB_SKILL_KEY_PREFIX}${record.sourceKey}.${limited ? 'instructions.' : ''}${record.remoteAssetId}`;
    let skill;
    try {
      skill = await this.skills.getSkill(record.tenantId, { key: skillKey });
    } catch (error) {
      if (!(error instanceof SkillError) || error.code !== 'skill_not_found') throw error;
      try {
        skill = await this.skills.createSkill({
          tenantId: record.tenantId,
          key: skillKey,
          ...display,
          name: presentation.name || parsed.name,
          description: presentation.description || String(parsed.metadata['description'] ?? ''),
          actor: input.actorUserId
        });
      } catch (createError) {
        if (!(createError instanceof SkillError) || createError.code !== 'skill_key_conflict')
          throw createError;
        skill = await this.skills.getSkill(record.tenantId, { key: skillKey });
      }
    }

    if (skill.status === 'archived')
      skill = await this.skills.restoreSkill(record.tenantId, skill.id);
    const manifest = manifestOf(inspection.files);
    const manifestDigest = canonicalSkillManifest(manifest).digest;
    const createdArtifacts: string[] = [];
    let published: Awaited<ReturnType<SkillService['publishRevision']>>;
    try {
      for (const file of inspection.files) {
        if (file.path !== SKILL_ENTRY_PATH && !assetKind(file.path)) continue;
        const artifact = await this.artifacts.put({
          tenantId: record.tenantId,
          name: `skill-hub/${record.sourceKey}/${record.sourceKey === PUBLIC_SKILL_SOURCE ? record.id : record.remoteAssetId}/${file.path}`,
          mediaType:
            file.path === SKILL_ENTRY_PATH ? 'text/markdown' : assetKind(file.path)!.mediaType,
          content: (async function* content() {
            yield file.bytes;
          })(),
          createdBy: input.actorUserId,
          idempotencyKey: `skill-hub:${record.id}:${file.digest}`,
          expectedDigest: file.digest
        });
        if (!artifact.replayed) createdArtifacts.push(artifact.record.id);
      }

      await this.store.updateAcquisition(record.tenantId, record.id, { manifestDigest });
      published = await this.skills.publishRevision({
        tenantId: record.tenantId,
        skillId: skill.id,
        actor: input.actorUserId,
        sourceDigest: record.archiveDigest!,
        manifest
      });
    } catch (error) {
      // A lost publication acknowledgement may hide a committed revision.
      // Never remove proof bytes that a durable revision already references;
      // if storage cannot answer this check, fail closed and retain them.
      const revisions = await this.skills.listRevisions(record.tenantId, skill.id);
      const committed = revisions.some((revision) => revision.manifestDigest === manifestDigest);
      const cleanup = await Promise.allSettled(
        (committed ? [] : createdArtifacts).map((id) => this.artifacts!.remove(record.tenantId, id))
      );
      if (cleanup.some((result) => result.status === 'rejected'))
        throw new SkillHubError(
          'hub_import_failed',
          'Installation failed and artifact cleanup requires retry.',
          { cause: error }
        );
      throw error;
    }
    const publication = await this.publications.capture(record.tenantId, published.revision.id);
    const installed =
      (await this.store.transitionAcquisition(record.tenantId, record.id, ['confirming'], {
        status: 'installed',
        failure: null,
        localSkillId: skill.id,
        localRevisionId: published.revision.id,
        publicationDigest: publication.revisionDigest,
        manifestDigest,
        entryContentDigest: hubArchiveDigest(entry.bytes)
      })) ?? (await this.store.getAcquisition(record.tenantId, record.id));
    if (!installed) throw new SkillHubError('hub_import_failed', 'Acquisition receipt was lost.');
    return installed;
  }

  private async linkExisting(
    record: HubAcquisitionRecord,
    prior: HubAcquisitionRecord
  ): Promise<HubAcquisitionRecord | null> {
    try {
      const revision = await this.skills.getRevision(record.tenantId, prior.localRevisionId!);
      if (revision.revoked || revision.status !== 'ready')
        throw new SkillHubError(
          'hub_import_failed',
          'The previously installed revision is revoked or unavailable; select another version.'
        );
      const skill = await this.skills.getSkill(record.tenantId, { id: prior.localSkillId! });
      if (prior.publicationDigest)
        await this.publications.resolve(record.tenantId, prior.publicationDigest);
      if (skill.status === 'archived') await this.skills.restoreSkill(record.tenantId, skill.id);
      const linked = await this.store.transitionAcquisition(
        record.tenantId,
        record.id,
        ['confirming'],
        {
          status: 'linked',
          failure: null,
          localSkillId: prior.localSkillId,
          localRevisionId: prior.localRevisionId,
          publicationDigest: prior.publicationDigest,
          manifestDigest: revision.manifestDigest,
          entryContentDigest: record.entryContentDigest
        }
      );
      return linked;
    } catch (error) {
      if (
        error instanceof SkillError &&
        ['skill_not_found', 'revision_not_found'].includes(error.code)
      )
        return null;
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Status / listing / use facts
  // -------------------------------------------------------------------------

  async status(tenantId: string, id: string): Promise<HubAcquisitionRecord | null> {
    return this.store.getAcquisition(tenantId, id);
  }

  async listInstalled(tenantId: string): Promise<
    Array<{
      record: HubAcquisitionRecord;
      skill: {
        id: string;
        key: string;
        name: import('@keeco/contracts').AssetText;
        description: import('@keeco/contracts').AssetText;
        i18n?: import('@keeco/contracts').AssetI18n | undefined;
        latestRevisionId?: string | null;
        status: string;
      } | null;
      revision: Pick<SkillRevisionRecord, 'id' | 'status' | 'revoked'> | null;
    }>
  > {
    const records: HubAcquisitionRecord[] = [];
    let before: { createdAt: string; id: string } | undefined;
    for (;;) {
      const page = await this.store.listAcquisitions(tenantId, {
        status: 'installed',
        limit: 500,
        ...(before ? { before } : {})
      });
      records.push(...page);
      if (page.length < 500) break;
      const last = page[page.length - 1]!;
      before = { createdAt: last.createdAt, id: last.id };
    }
    const result = [];
    for (const record of records) {
      let skill = null;
      let revision = null;
      if (record.localSkillId) {
        try {
          const found = await this.skills.getSkill(tenantId, { id: record.localSkillId });
          skill = {
            id: found.id,
            key: found.key,
            name: found.name,
            description: found.description,
            i18n: found.i18n,
            status: found.status,
            latestRevisionId: found.latestRevisionId
          };
        } catch (error) {
          if (!(error instanceof SkillError) || error.code !== 'skill_not_found') throw error;
        }
      }
      if (skill && record.localRevisionId) {
        try {
          const found = await this.skills.getRevision(tenantId, record.localRevisionId);
          if (found.skillId === skill.id)
            revision = { id: found.id, status: found.status, revoked: found.revoked };
        } catch (error) {
          if (!(error instanceof SkillError) || error.code !== 'revision_not_found') throw error;
        }
      }
      result.push({ record, skill, revision });
    }
    return result;
  }

  /**
   * The installed acquisition owning a LOCAL skill id, or null when the skill
   * is not hub-sourced (locally authored skills never produce hub use facts).
   * Use-fact recording calls this to decide hub ownership before writing.
   */
  async acquisitionOfSkill(
    tenantId: string,
    localSkillId: string
  ): Promise<HubAcquisitionRecord | null> {
    return this.store.findInstalledByLocalSkill(tenantId, localSkillId);
  }

  /** Record one use fact; duplicate dedupe keys replay the original. */
  async recordUse(input: HubUseRecordInput): Promise<'created' | 'replayed'> {
    await this.skills.getSkill(input.tenantId, { id: input.skillId });
    if (input.revisionId) {
      const revision = await this.skills.getRevision(input.tenantId, input.revisionId);
      if (revision.skillId !== input.skillId)
        throw new SkillHubError('hub_not_found', 'Revision does not belong to the skill.');
    }
    if (input.useKind === 'applied' && !input.revisionId)
      throw new SkillHubError(
        'hub_invalid_request',
        'Applied facts must reference the pinned revision they were applied under.'
      );
    const fact: HubSkillUseFacts = {
      id: newEntityId(),
      tenantId: input.tenantId,
      principalUserId: input.principalUserId,
      sessionId: input.sessionId ?? null,
      inputId: input.inputId ?? null,
      runId: input.runId ?? null,
      callId: input.callId ?? null,
      skillId: input.skillId,
      revisionId: input.revisionId ?? null,
      publicationDigest: input.publicationDigest ?? null,
      entryContentDigest: input.entryContentDigest ?? null,
      referenceDigests: input.referenceDigests ?? [],
      useKind: input.useKind,
      dedupeKey: input.dedupeKey,
      createdAt: this.now().toISOString()
    };
    return this.store.insertUseFact(fact);
  }

  listUseFacts(tenantId: string, filter: HubUseFactFilter): Promise<HubSkillUseFacts[]> {
    return this.store.listUseFacts(tenantId, filter);
  }
}

// ---------------------------------------------------------------------------
// Package inspection (pure; ZIP safety + community and KeeCo bounds).
// ---------------------------------------------------------------------------

/**
 * P1-02 community protocol: the hub declares the package ENTRY DIRECTORY —
 * its slug grammar, e.g. 'community.event-kit' — while the real archive
 * entry is the SKILL.md file inside it. A declaration that already names the
 * file ('pkg/SKILL.md') resolves exactly as before; a directory form (with
 * or without a trailing slash) resolves to `<dir>/SKILL.md`. Anything else
 * that matches no real file entry fails honestly with both candidates named.
 */
function resolveEntryFilePath(entries: readonly { name: string }[], declared: string): string {
  const normalized = declared.replaceAll('\\', '/').replace(/\/+$/, '');
  const candidates = [normalized, `${normalized}/${SKILL_ENTRY_PATH}`];
  const resolved = candidates.find(
    (candidate) =>
      candidate.endsWith(SKILL_ENTRY_PATH) &&
      entries.some((entry) => entry.name === candidate && !entry.name.endsWith('/'))
  );
  if (!resolved)
    throw new SkillHubError(
      'hub_entry_invalid',
      `Declared entry ${declared} matches no SKILL.md in the package (tried ${candidates.join(', ')}).`
    );
  return resolved;
}

function decodeHead(bytes: Uint8Array, limit = 4096): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, limit), {
      stream: bytes.length > limit
    });
  } catch {
    return null;
  }
}

/** Package names are kept exactly as published — misspellings included. */
export function inspectHubPackage(
  bytes: Uint8Array,
  filesystem: HubFilesystemView
): HubPackageInspection {
  if (bytes.length > HUB_COMMUNITY_PACKAGE_MAX_BYTES)
    throw new SkillHubError('hub_package_too_large', 'Package exceeds the 16 MiB community cap.');
  let parsed;
  try {
    parsed = parseZip(bytes);
  } catch (cause) {
    throw new SkillHubError('hub_archive_unsafe', 'Package is not a readable ZIP archive.', {
      cause
    });
  }
  const findings: HubInspectionFinding[] = [];
  const seen = new Set<string>();
  const unixMode = (entry: { externalAttr: number }): number =>
    (entry.externalAttr >>> 16) & 0xffff;
  let totalUncompressed = 0;
  const fileEntries = parsed.entries.filter((entry) => !entry.name.endsWith('/'));
  for (const entry of fileEntries) {
    const name = entry.name;
    if ((entry.flagBits & 0x0001) !== 0)
      throw new SkillHubError('hub_archive_unsafe', `Encrypted entry ${name} is not allowed.`);
    if ((unixMode(entry) & 0o170000) === 0o120000)
      throw new SkillHubError('hub_archive_unsafe', `Symlink entry ${name} is not allowed.`);
    if (seen.has(name))
      throw new SkillHubError('hub_archive_unsafe', `Duplicate entry path ${name}.`);
    seen.add(name);
    totalUncompressed += entry.uncompressedSize;
    if (entry.uncompressedSize > HUB_COMMUNITY_FILE_MAX_BYTES)
      findings.push({
        code: 'file_too_large',
        details: { path: name },
        message: `Entry ${name} exceeds the 8 MiB community per-file cap.`,
        severity: 'blocking'
      });
  }
  if (fileEntries.length > HUB_COMMUNITY_MAX_ENTRIES)
    findings.push({
      code: 'too_many_entries',
      details: { count: fileEntries.length, limit: HUB_COMMUNITY_MAX_ENTRIES },
      message: `Package has ${fileEntries.length} entries; the community cap is ${HUB_COMMUNITY_MAX_ENTRIES}.`,
      severity: 'blocking'
    });
  if (totalUncompressed > HUB_COMMUNITY_PACKAGE_MAX_BYTES)
    findings.push({
      code: 'package_too_large',
      message: 'Uncompressed package content exceeds the 16 MiB community cap.',
      severity: 'blocking'
    });

  // P1-02: the declared entry may be the community directory form; resolve
  // it to the real archive file before anything else keys off the path.
  const entryPath = resolveEntryFilePath(parsed.entries, filesystem.entryPath);
  const prefix = entryPath.slice(0, entryPath.length - SKILL_ENTRY_PATH.length);

  const files: HubPackageFile[] = [];
  for (const candidate of fileEntries) {
    const relative =
      prefix && candidate.name.startsWith(prefix)
        ? candidate.name.slice(prefix.length)
        : candidate.name;
    if (relative === '') continue;
    if (prefix && !candidate.name.startsWith(prefix)) {
      findings.push({
        code: 'unrelated_file',
        details: { path: candidate.name },
        message: `Entry ${candidate.name} is outside the entry directory and is not imported.`,
        severity: 'info'
      });
      continue;
    }
    let content: Uint8Array;
    try {
      content = readPartBytes(candidate, nodeZipHost);
    } catch (cause) {
      throw new SkillHubError(
        'hub_archive_unsafe',
        `Entry ${candidate.name} failed CRC/size verification.`,
        { cause }
      );
    }
    const digest = hubArchiveDigest(content);
    if (relative === SKILL_ENTRY_PATH) {
      files.push({
        path: SKILL_ENTRY_PATH,
        kind: 'instruction',
        mediaType: 'text/markdown',
        bytes: content,
        digest
      });
      continue;
    }
    const kind = assetKind(relative);
    if (!kind) {
      findings.push({
        code: 'unsupported_asset_type',
        details: { path: relative },
        message: `Entry ${relative} has no supported skill media type and is not imported.`,
        severity: 'warning'
      });
      continue;
    }
    files.push({ path: relative, ...kind, bytes: content, digest });
  }

  const entryFile = files.find((file) => file.path === SKILL_ENTRY_PATH);
  if (!entryFile)
    throw new SkillHubError(
      'hub_entry_invalid',
      'The package entry is not exactly SKILL.md within its directory.'
    );

  // KeeCo import bounds are stricter than the community's; exceeding them
  // fails with an explicit finding instead of truncating.
  if (entryFile.bytes.length > MAX_SKILL_ENTRY_BYTES)
    findings.push({
      code: 'entry_too_large',
      details: { bytes: entryFile.bytes.length, limit: MAX_SKILL_ENTRY_BYTES },
      message: `SKILL.md is ${entryFile.bytes.length} bytes; the local import bound is ${MAX_SKILL_ENTRY_BYTES}.`,
      severity: 'blocking'
    });
  const assets = files.filter((file) => file.path !== SKILL_ENTRY_PATH);
  if (assets.length > MAX_SKILL_ASSETS)
    findings.push({
      code: 'too_many_assets',
      details: { count: assets.length, limit: MAX_SKILL_ASSETS },
      message: `Package carries ${assets.length} assets; the local import bound is ${MAX_SKILL_ASSETS}.`,
      severity: 'blocking'
    });
  const oversized = assets.find((file) => file.bytes.length > MAX_SKILL_ASSET_BYTES);
  if (oversized)
    findings.push({
      code: 'asset_too_large',
      details: { path: oversized.path, limit: MAX_SKILL_ASSET_BYTES },
      message: `Asset ${oversized.path} exceeds the local ${MAX_SKILL_ASSET_BYTES}-byte bound.`,
      severity: 'blocking'
    });
  const referenceBytes = assets
    .filter((file) => file.kind === 'reference')
    .reduce((sum, file) => sum + file.bytes.length, 0);
  if (referenceBytes > MAX_SKILL_REFERENCE_BYTES)
    findings.push({
      code: 'reference_budget_exceeded',
      message: 'Reference assets exceed the local 4 MiB budget.',
      severity: 'blocking'
    });

  // Validate the original standard skill name independently of the community
  // archive directory, which can change when another author forks the package.
  try {
    const skill = parseCommunitySkill(entryFile.bytes);
    findings.push({
      code: 'skill_metadata',
      message: skill.name,
      details: {
        name: skill.name,
        ...(typeof skill.metadata['description'] === 'string'
          ? { description: skill.metadata['description'].slice(0, 1024) }
          : {}),
        ...(skill.allowedTools ? { allowedTools: skill.allowedTools } : {})
      },
      severity: 'info'
    });
  } catch (cause) {
    throw new SkillHubError(
      'hub_entry_invalid',
      cause instanceof Error ? cause.message : 'SKILL.md does not parse as a standard agent skill.',
      { cause }
    );
  }

  try {
    canonicalSkillManifest(manifestOf(files));
  } catch (error) {
    if (!(error instanceof SkillError)) throw error;
    findings.push({
      code: 'invalid_manifest',
      message: 'Package paths, media types or asset sizes violate the skill manifest rules.',
      severity: 'blocking'
    });
  }

  return {
    files,
    entry: entryFile,
    // The RESOLVED archive path (directory-form declarations included), so
    // installers derive the skill directory from what the archive actually
    // carries rather than re-interpreting the hub's declaration.
    entryPath,
    findings,
    installable: !findings.some((finding) => finding.severity === 'blocking'),
    inspectionVersion: HUB_INSPECTION_VERSION
  };
}

// ---------------------------------------------------------------------------
// Concurrency helpers.
// ---------------------------------------------------------------------------

const inProcessLocks = new Map<string, Promise<void>>();

const InProcessLocks = {
  async run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const prior = inProcessLocks.get(key) ?? Promise.resolve();
    let settle!: () => void;
    const gate = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const chain = prior.then(() => gate);
    inProcessLocks.set(key, chain);
    try {
      await prior.catch(() => undefined);
      return await operation();
    } finally {
      settle();
      if (inProcessLocks.get(key) === chain) inProcessLocks.delete(key);
    }
  }
};
