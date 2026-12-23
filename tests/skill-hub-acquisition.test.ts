/**
 * US11-4 Skill Hub acquisition — the two-phase preview→confirm protocol over
 * a scripted hub client with the REAL acquisition service, the REAL
 * SkillService (in-memory store), the REAL package inspection (real ZIP
 * parsing), a fake artifacts sink and a fake publications port:
 * - happy path: the local skill key is linkee.<sourceKey>.<remoteAssetId>,
 *   the revision's sourceDigest is the ARCHIVE digest, assets land in the
 *   artifacts plane under idempotencyKey skill-hub:<digest>, a publication is
 *   captured, and confirm replays the installed receipt without side effects;
 * - same remote version + different bytes refuses hub_source_conflict and
 *   creates nothing; a declared digest that does not match the bytes refuses
 *   hub_digest_mismatch before any record is written;
 * - the same fingerprint (source/asset/version/digest) reuses the existing
 *   revision through linkExisting — never a duplicate publication;
 * - packages missing the declared entry, root-level entries, and frontmatter
 *   names that do not match their directory preview as failed and never
 *   confirm (hub_import_failed);
 * - use facts: 'applied' requires the pinned revision, duplicate dedupe keys
 *   replay, and acquisitionOfSkill decides hub ownership (null = local).
 *
 * WRITTEN, NOT RUN — executed in the unified verification phase.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  HUB_SKILL_KEY_PREFIX,
  InMemorySkillHubStore,
  InMemorySkillStore,
  PublicSkillSource,
  SkillHubAcquisitionService,
  SkillHubClient,
  SkillHubError,
  SkillService,
  canonicalSkillManifest,
  hubArchiveDigest,
  type HubArtifactSink,
  type HubFilesystemView,
  type HubTarget,
  type SkillPublicationService
} from '@keeco/skills';
import { zipFromParts } from '../packages/office-kernel/src/zip.js';

const TENANT = 'tenant-a';
const ACTOR = 'usr_hubactor01';
const ASSET_ID = '0196e5f0-9abc-7abc-8def-0123456789ab';
const NOW = new Date('2026-10-01T00:00:00.000Z');
const ENCODER = new TextEncoder();

const ENTRY_TEXT = [
  '---',
  'name: word-processor',
  'description: 文档整理技能，处理排版与批量转换任务。',
  '---',
  '',
  '# Word Processor',
  '',
  '按步骤整理文档：先扫描结构，再统一排版，最后输出核对清单。'
].join('\n');

const ENTRY_BYTES = ENCODER.encode(ENTRY_TEXT);
const CATALOG_BYTES = ENCODER.encode(
  JSON.stringify({ key: 'community.word-processor', author: '远端作者' })
);
const SCRIPT_BYTES = ENCODER.encode('def format(doc):\n    return doc\n');
const UNRELATED_BYTES = ENCODER.encode('outside the entry directory\n');
const BINARY_BYTES = ENCODER.encode('\x00\x01\x02binary logo\x00');

/** Deterministic package: entry + reference + code, plus an out-of-prefix
 * file (info finding) and an unsupported media type (warning finding). */
const PARTS: Record<string, Uint8Array> = {
  'word-processor/SKILL.md': ENTRY_BYTES,
  'word-processor/references/catalog.json': CATALOG_BYTES,
  'word-processor/scripts/format.py': SCRIPT_BYTES,
  'unrelated/README.txt': UNRELATED_BYTES,
  'word-processor/assets/logo.bin': BINARY_BYTES
};
const PACKAGE = zipFromParts(PARTS);
const PACKAGE_DIGEST = hubArchiveDigest(PACKAGE);
const ENTRY_DIGEST = hubArchiveDigest(ENTRY_BYTES);
const CATALOG_DIGEST = hubArchiveDigest(CATALOG_BYTES);
const SCRIPT_DIGEST = hubArchiveDigest(SCRIPT_BYTES);
const EMPTY_OBJECT_DIGEST = hubArchiveDigest(ENCODER.encode('{}'));
const SKILL_KEY = `${HUB_SKILL_KEY_PREFIX}community.${ASSET_ID}`;
const SKILL_MD = 'SKILL.md';

/** P1-02 community protocol fixture: the hub declares the ENTRY DIRECTORY
 * (its slug grammar, dots allowed); the archive entry is the SKILL.md file
 * inside it and the standard name adapts the slug to hyphens. */
const COMMUNITY_ENTRY_BYTES = ENCODER.encode(
  [
    '---',
    'name: community-event-kit',
    'description: 社区活动策划技能，覆盖日程、物料与预算清单。',
    '---',
    '',
    '# Community Event Kit',
    '',
    '按模板生成活动方案：日程、物料清单、预算核对。'
  ].join('\n')
);
const COMMUNITY_PARTS: Record<string, Uint8Array> = {
  'community.event-kit/SKILL.md': COMMUNITY_ENTRY_BYTES,
  'community.event-kit/references/checklist.json': CATALOG_BYTES
};

const PREVIEW_INPUT = {
  tenantId: TENANT,
  actorUserId: ACTOR,
  sourceKey: 'community',
  remoteAssetId: ASSET_ID,
  version: '1.2.0'
};

const concat = (chunks: Uint8Array[]): Uint8Array => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
};

/** Hub stand-in serving one immutable view + swappable package bytes. The
 * verifyDeclared mirror keeps the real client's declared-digest contract. */
class ScriptedHub {
  readonly calls = { filesystem: 0, packageArchive: 0, verifyDeclared: 0 };
  private view: HubFilesystemView;
  private bytes: Uint8Array;

  constructor(
    options: {
      parts?: Record<string, Uint8Array>;
      entryPath?: string;
      version?: string;
      /** Non-null = archive source with a hub-declared digest. */
      declaredDigest?: string | null;
    } = {}
  ) {
    const parts = options.parts ?? PARTS;
    this.bytes = zipFromParts(parts);
    const declared = options.declaredDigest === undefined ? null : options.declaredDigest;
    this.view = {
      sourceKey: 'community',
      remoteAssetId: ASSET_ID,
      version: options.version ?? '1.2.0',
      publishSource: 'community',
      entryPath: options.entryPath ?? 'word-processor/SKILL.md',
      metadata: { name: 'word-processor' },
      originUrl: 'https://linkee.ac.cn/community/word-processor',
      files: Object.entries(parts).map(([path, bytes]) => ({ path, bytes: bytes.length })),
      download: {
        kind: declared ? 'archive' : 'url',
        url: 'https://linkee.ac.cn/community/word-processor/download',
        digest: declared,
        bytes: declared ? this.bytes.length : null
      },
      fetchedAt: NOW.toISOString(),
      stale: false
    };
  }

  /** Same remote version, different bytes — the source-conflict shape. */
  swapBytes(parts: Record<string, Uint8Array>): void {
    this.bytes = zipFromParts(parts);
  }

  async filesystem(_sourceKey: string, _remoteAssetId: string, _version: string) {
    this.calls.filesystem += 1;
    return { ...this.view, files: [...this.view.files] };
  }

  async packageArchive(_sourceKey: string, _remoteAssetId: string, _version: string) {
    this.calls.packageArchive += 1;
    return {
      bytes: this.bytes,
      digest: hubArchiveDigest(this.bytes),
      version: this.view.version,
      etag: null,
      sourceKind: 'archive' as const,
      finalUrl: this.view.download.url,
      integrity: 'snapshot' as const,
      redirectHops: 0
    };
  }

  verifyDeclared(download: { digest: string; bytes: Uint8Array }, view: HubFilesystemView): void {
    this.calls.verifyDeclared += 1;
    const declared = view.download.digest;
    if (declared !== null && declared !== download.digest)
      throw new SkillHubError(
        'hub_digest_mismatch',
        'Package bytes do not match the digest declared by the hub.'
      );
    if (view.download.bytes !== null && view.download.bytes !== download.bytes.length)
      throw new SkillHubError(
        'hub_digest_mismatch',
        'Package size does not match the manifest declared by the hub.'
      );
  }
}

class MemoryArtifactSink implements HubArtifactSink {
  readonly removed: string[] = [];
  async remove(_tenantId: string, id: string) {
    this.removed.push(id);
  }
  readonly puts: {
    name: string;
    mediaType: string;
    digest: string;
    sizeBytes: number;
    idempotencyKey: string | undefined;
    expectedDigest: string | undefined;
    replayed: boolean;
  }[] = [];
  private readonly records = new Map<string, { id: string; digest: string; sizeBytes: number }>();

  async put(input: Parameters<HubArtifactSink['put']>[0]) {
    const chunks: Uint8Array[] = [];
    for await (const chunk of input.content) chunks.push(chunk);
    const bytes = concat(chunks);
    const digest = hubArchiveDigest(bytes);
    if (input.expectedDigest && input.expectedDigest !== digest)
      throw new Error(`artifact digest mismatch: expected ${input.expectedDigest}, got ${digest}`);
    const summary = {
      name: input.name,
      mediaType: input.mediaType,
      digest,
      sizeBytes: bytes.length,
      idempotencyKey: input.idempotencyKey,
      expectedDigest: input.expectedDigest,
      replayed: false
    };
    if (input.idempotencyKey) {
      const existing = this.records.get(input.idempotencyKey);
      if (existing) return { record: existing, replayed: true };
    }
    const record = {
      id: `art_${(this.records.size + 1).toString().padStart(3, '0')}`,
      digest,
      sizeBytes: bytes.length
    };
    if (input.idempotencyKey) this.records.set(input.idempotencyKey, record);
    this.puts.push(summary);
    return { record, replayed: false };
  }
}

class MemoryPublications {
  readonly captures: { tenantId: string; revisionId: string; digest: string }[] = [];
  readonly resolves: { tenantId: string; digest: string }[] = [];
  private counter = 0;

  async capture(tenantId: string, revisionId: string) {
    this.counter += 1;
    const digest = `sha256:pub${this.counter.toString().padStart(60, '0')}`;
    this.captures.push({ tenantId, revisionId, digest });
    return { revisionDigest: digest };
  }

  async resolve(tenantId: string, digest: string) {
    this.resolves.push({ tenantId, digest });
    const found = this.captures.find((capture) => capture.digest === digest);
    if (!found) throw new Error(`unknown publication digest ${digest}`);
    return { revisionId: found.revisionId, revisionDigest: digest };
  }
}

interface HubFixture {
  service: SkillHubAcquisitionService;
  skills: SkillService;
  skillStore: InMemorySkillStore;
  hubStore: InMemorySkillHubStore;
  hub: ScriptedHub;
  sink: MemoryArtifactSink | null;
  publications: MemoryPublications;
}

function fixture(
  options: { hub?: ScriptedHub; sink?: MemoryArtifactSink | null } = {}
): HubFixture {
  const skillStore = new InMemorySkillStore();
  const skills = new SkillService(skillStore, () => NOW);
  const hubStore = new InMemorySkillHubStore();
  const sink = options.sink === undefined ? new MemoryArtifactSink() : options.sink;
  const publications = new MemoryPublications();
  const hub = options.hub ?? new ScriptedHub();
  const service = new SkillHubAcquisitionService(
    hub as unknown as SkillHubClient,
    skills,
    sink,
    publications as unknown as SkillPublicationService,
    hubStore,
    { now: () => NOW }
  );
  return { service, skills, skillStore, hubStore, hub, sink, publications };
}

async function installOnce(f: HubFixture) {
  const preview = await f.service.preview(PREVIEW_INPUT);
  const installed = await f.service.confirm({
    tenantId: TENANT,
    actorUserId: ACTOR,
    acquisitionId: preview.record.id
  });
  return { preview, installed };
}

const confirmBy = (
  f: HubFixture,
  overrides: Partial<{ acquisitionId: string; token: string; actorUserId: string }> = {}
) => f.service.confirm({ tenantId: TENANT, actorUserId: ACTOR, ...overrides });

describe('community package links', () => {
  const input = {
    tenantId: TENANT,
    actorUserId: ACTOR,
    url: `https://linkee.ac.cn/api/skills/package?id=${ASSET_ID}&version=1.0.2`
  };
  const compatibility = { operatingSystems: ['linux', 'win32'], clientTypes: [] };
  function setup(operatingSystem: HubTarget['operatingSystem'], declared = false) {
    const read = vi.fn(async () => ENTRY_BYTES);
    const declaration = {
      compatibility,
      version: '1.0.2',
      entryPath: 'word-processor',
      ...(declared
        ? { download: { kind: 'archive', digest: PACKAGE_DIGEST, bytes: PACKAGE.length } }
        : {})
    };
    const fetch = vi.fn(async (url: string) =>
      new URL(url).pathname.endsWith('/filesystem')
        ? Response.json(declaration)
        : new Response(new Uint8Array(PACKAGE))
    );
    const client = new SkillHubClient({
      sources: [{ key: 'community', origin: 'https://linkee.ac.cn' }],
      credentials: { resolveApiKey: async () => null },
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      publicSkills: new PublicSkillSource(read),
      fetch
    });
    const sink = new MemoryArtifactSink();
    const service = new SkillHubAcquisitionService(
      client,
      new SkillService(new InMemorySkillStore(), () => NOW),
      sink,
      new MemoryPublications() as unknown as SkillPublicationService,
      new InMemorySkillHubStore(),
      { target: { operatingSystem, clientType: 'desktop' } }
    );
    return { service, read, fetch, sink, declaration };
  }

  it('uses the configured hub and preserves version and approval for a pasted package URL', async () => {
    const { service, read, fetch } = setup('linux');
    const [preview] = await service.previewPublic(input);
    expect(preview?.record).toMatchObject({
      sourceKey: 'community',
      remoteAssetId: ASSET_ID,
      actualVersion: '1.0.2',
      status: 'previewed',
      installable: true
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      input.url.replace('/package?', '/filesystem?'),
      input.url
    ]);
    expect(read).not.toHaveBeenCalled();
  });

  it('requires the link, explicit version and hub response to agree', async () => {
    const { service, fetch } = setup('linux');
    await expect(service.previewPublic({ ...input, version: '1.0.3' })).rejects.toMatchObject({
      code: 'hub_invalid_request'
    });
    expect(fetch).not.toHaveBeenCalled();
    await expect(
      service.previewPublic({ ...input, url: input.url.replace('1.0.2', '1.0.3') })
    ).rejects.toMatchObject({ code: 'hub_source_conflict' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses an incompatible host before downloading the package', async () => {
    const { service, read, fetch } = setup('darwin');
    await expect(service.previewPublic(input)).rejects.toMatchObject({
      code: 'hub_incompatible_platform',
      message: expect.stringMatching(/macOS \(desktop\).*Linux and Windows/),
      platform: { target: { operatingSystem: 'darwin', clientType: 'desktop' }, compatibility }
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });

  it('publishes only the reviewed instructions and can uninstall and reinstall them', async () => {
    const { service, sink } = setup('darwin', true);
    await expect(service.preview({ ...PREVIEW_INPUT, version: '1.0.2' })).rejects.toMatchObject({
      code: 'hub_incompatible_platform'
    });
    const [preview] = await service.previewPublic(input);
    expect(preview!.record.findings).toContainEqual(
      expect.objectContaining({ code: 'instructions_only' })
    );
    expect(preview!.files.map((file) => file.path)).toEqual(['SKILL.md']);
    expect(sink.puts).toHaveLength(0);
    const [installed] = await service.confirmMany(TENANT, ACTOR, [preview!.record.id]);
    expect(installed!.manifestDigest).toBe(preview!.record.previewManifestDigest);
    expect(installed!.archiveDigest).toBe(PACKAGE_DIGEST);
    expect(sink.puts.map((file) => file.digest)).toEqual([ENTRY_DIGEST]);
    await service.uninstall(TENANT, installed!.localSkillId!);
    const [again] = await service.previewPublic(input);
    expect(again!.alreadyInstalled).toBeNull();
    const [linked] = await service.confirmMany(TENANT, ACTOR, [again!.record.id]);
    expect(linked!.localRevisionId).toBe(installed!.localRevisionId);
    expect(sink.puts).toHaveLength(1);
  });

  it('does not expand an instruction-only approval when platform metadata changes', async () => {
    const { service, declaration, sink } = setup('darwin', true);
    const [preview] = await service.previewPublic(input);
    declaration.compatibility = { operatingSystems: ['darwin'], clientTypes: [] };
    await expect(service.confirmMany(TENANT, ACTOR, [preview!.record.id])).rejects.toMatchObject({
      code: 'hub_source_conflict'
    });
    expect(sink.puts).toHaveLength(0);
  });

  it('rejects ambiguous links without granting other URLs access to the hub transport', async () => {
    const { service, read, fetch } = setup('linux');
    for (const url of [
      input.url.replace('https:', 'http:'),
      input.url.replace('linkee.ac.cn', 'linkee.ac.cn.example'),
      input.url.replace('linkee.ac.cn', 'user@linkee.ac.cn'),
      input.url.replace('7abc', '4abc'),
      input.url.replace('1.0.2', 'latest'),
      input.url + '&version=1.0.2',
      input.url + '&token=secret',
      input.url + '#entry'
    ])
      await expect(service.previewPublic({ ...input, url })).rejects.toMatchObject({
        code: 'hub_invalid_request'
      });
    expect(fetch).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    const [external] = await service.previewPublic({
      ...input,
      url: 'https://example.org/SKILL.md'
    });
    expect(external?.record.sourceKey).toBe('public.https');
  });
});

describe('skill hub acquisition (US11-4, in-memory twin)', () => {
  it('keeps the complete UTF-8 prefix when a preview ends inside a Chinese character', async () => {
    const prefix = ENTRY_TEXT + 'x'.repeat(4095 - ENTRY_BYTES.length);
    const parts = { 'word-processor/SKILL.md': ENCODER.encode(prefix + '中文') };
    const { service } = fixture({ hub: new ScriptedHub({ parts }) });
    expect((await service.preview(PREVIEW_INPUT)).entryHead).toBe(prefix);
  });

  it('installs a hub package end to end: skill key, digests, artifacts, publication', async () => {
    const f = fixture();
    const preview = await f.service.preview(PREVIEW_INPUT);
    expect(preview.record.status).toBe('previewed');
    expect(preview.record.installable).toBe(true);
    expect(preview.record.actualVersion).toBe('1.2.0');
    expect(preview.record.archiveDigest).toBe(PACKAGE_DIGEST);
    expect(preview.record.entryContentDigest).toBe(ENTRY_DIGEST);
    expect(preview.entryHead?.startsWith('---')).toBe(true);
    expect(preview.entryHead).toContain('word-processor');
    // Only in-prefix files with supported media types are imported.
    expect(preview.files.map((file) => file.path)).toEqual([
      'SKILL.md',
      'references/catalog.json',
      'scripts/format.py'
    ]);
    expect(preview.record.findings).toEqual([
      {
        code: 'unrelated_file',
        details: { path: 'unrelated/README.txt' },
        message: expect.stringContaining('unrelated/README.txt'),
        severity: 'info'
      },
      {
        code: 'unsupported_asset_type',
        details: { path: 'assets/logo.bin' },
        message: expect.stringContaining('assets/logo.bin'),
        severity: 'warning'
      },
      {
        code: 'skill_metadata',
        severity: 'info',
        message: 'word-processor',
        details: { name: 'word-processor', description: '文档整理技能，处理排版与批量转换任务。' }
      }
    ]);

    const installed = await confirmBy(f, { acquisitionId: preview.record.id });
    expect(installed.status).toBe('installed');
    expect(installed.failure).toBeNull();
    expect(installed.localSkillId).toBeTruthy();
    expect(installed.localRevisionId).toBeTruthy();
    expect(installed.publicationDigest).toBe(f.publications.captures[0]?.digest);

    // The local identity: linkee.<sourceKey>.<remoteAssetId>.
    const skill = await f.skills.getSkill(TENANT, { key: SKILL_KEY });
    expect(skill.id).toBe(installed.localSkillId);
    expect(skill.name).toEqual('word-processor');
    expect(skill.latestRevisionId).toBe(installed.localRevisionId);

    const revision = await f.skills.getRevision(TENANT, installed.localRevisionId!);
    expect(revision.status).toBe('ready');
    expect(revision.revoked).toBe(false);
    expect(revision.sourceDigest).toBe(PACKAGE_DIGEST);
    expect(revision.manifestDigest).toBe(installed.manifestDigest);
    // The sealed manifest is exactly the imported files, content-addressed.
    expect(revision.manifestDigest).toBe(
      canonicalSkillManifest({
        name: 'word-processor',
        description: '文档整理技能，处理排版与批量转换任务。',
        entry: 'SKILL.md',
        assets: [
          {
            path: 'SKILL.md',
            kind: 'instruction',
            mediaType: 'text/markdown',
            contentDigest: ENTRY_DIGEST,
            sizeBytes: ENTRY_BYTES.length
          },
          {
            path: 'references/catalog.json',
            kind: 'reference',
            mediaType: 'application/json',
            contentDigest: CATALOG_DIGEST,
            sizeBytes: CATALOG_BYTES.length
          },
          {
            path: 'scripts/format.py',
            kind: 'code',
            mediaType: 'text/x-python',
            contentDigest: SCRIPT_DIGEST,
            sizeBytes: SCRIPT_BYTES.length
          }
        ],
        inputSchemaDigest: EMPTY_OBJECT_DIGEST,
        outputSchemaDigest: EMPTY_OBJECT_DIGEST,
        operations: ['execute']
      }).digest
    );

    // Bytes landed in the artifacts plane first, digest-verified, idempotent.
    expect(f.sink!.puts).toHaveLength(3);
    for (const put of f.sink!.puts) {
      expect(put.idempotencyKey).toBe(`skill-hub:${preview.record.id}:${put.digest}`);
      expect(put.expectedDigest).toBe(put.digest);
    }
    expect(new Set(f.sink!.puts.map((put) => put.name))).toEqual(
      new Set([
        `skill-hub/community/${ASSET_ID}/SKILL.md`,
        `skill-hub/community/${ASSET_ID}/references/catalog.json`,
        `skill-hub/community/${ASSET_ID}/scripts/format.py`
      ])
    );
    // Preview downloaded once, confirm re-downloaded and re-verified.
    expect(f.hub.calls.packageArchive).toBe(2);
  });

  it('confirm replays the installed receipt with no new side effects', async () => {
    const f = fixture();
    const first = await installOnce(f);
    const again = await confirmBy(f, { acquisitionId: first.installed.id });
    expect(again.status).toBe('installed');
    expect(again.localRevisionId).toBe(first.installed.localRevisionId);
    expect(again.publicationDigest).toBe(first.installed.publicationDigest);
    expect(f.publications.captures).toHaveLength(1);
    expect(f.sink!.puts).toHaveLength(3);
    expect(f.hub.calls.packageArchive).toBe(2); // no re-download for the replay
  });

  it('confirms by the server-minted token and refuses a foreign actor', async () => {
    const f = fixture();
    const preview = await f.service.preview(PREVIEW_INPUT);
    const byToken = await f.service.confirm({
      tenantId: TENANT,
      actorUserId: ACTOR,
      token: preview.record.token
    });
    expect(byToken.status).toBe('installed');
    const preview2 = await f.service.preview(PREVIEW_INPUT);
    await expect(
      f.service.confirm({
        tenantId: TENANT,
        actorUserId: 'usr_intruder1',
        token: preview2.record.token
      })
    ).rejects.toMatchObject({ code: 'hub_not_found' });
  });

  it('binds approval to the preview entry and manifest, not just archive bytes', async () => {
    const f = fixture();
    const preview = await f.service.preview(PREVIEW_INPUT);
    const changed = await f.hubStore.updateAcquisition(TENANT, preview.record.id, {
      declaredDigest: preview.record.archiveDigest,
      previewManifestDigest: `sha256:${'f'.repeat(64)}`
    });
    expect(changed).toMatchObject({
      declaredDigest: preview.record.archiveDigest,
      previewManifestDigest: `sha256:${'f'.repeat(64)}`
    });
    await expect(confirmBy(f, { acquisitionId: preview.record.id })).rejects.toMatchObject({
      code: 'hub_source_conflict'
    });
    expect(f.sink!.puts).toEqual([]);
  });

  it.each([
    ['word-processor/references/empty.md', new Uint8Array()],
    ['word-processor/references/space name.md', ENCODER.encode('reference')],
    ['word-processor/scripts/empty.ts', new Uint8Array()]
  ])('rejects manifest-invalid asset %s during preview', async (path, content) => {
    const f = fixture({
      hub: new ScriptedHub({ parts: { ...PARTS, [path as string]: content as Uint8Array } })
    });
    const preview = await f.service.preview(PREVIEW_INPUT);
    expect(preview.record.installable).toBe(false);
    expect(preview.record.findings.some((finding) => finding.code === 'invalid_manifest')).toBe(
      true
    );
    await expect(confirmBy(f, { acquisitionId: preview.record.id })).rejects.toMatchObject({
      code: 'hub_import_failed'
    });
    expect(f.sink!.puts).toEqual([]);
  });

  it('cleans newly created artifacts when revision publication fails', async () => {
    const f = fixture();
    const preview = await f.service.preview(PREVIEW_INPUT);
    vi.spyOn(f.skills, 'publishRevision').mockRejectedValue(new Error('storage failure'));
    await expect(confirmBy(f, { acquisitionId: preview.record.id })).rejects.toMatchObject({
      code: 'hub_import_failed'
    });
    expect(f.sink!.removed).toHaveLength(3);
  });

  it('reinstall restores an archived skill without publishing a duplicate', async () => {
    const f = fixture();
    const first = await installOnce(f);
    await f.skills.archiveSkill(TENANT, first.installed.localSkillId!);
    expect((await f.service.listInstalled(TENANT))[0]?.skill?.status).toBe('archived');
    const next = await f.service.preview(PREVIEW_INPUT);
    const restored = await confirmBy(f, { acquisitionId: next.record.id });
    expect(restored.status).toBe('linked');
    expect((await f.skills.getSkill(TENANT, { id: restored.localSkillId! })).status).toBe('active');
    expect(f.publications.captures).toHaveLength(1);
  });

  it('lists skills beyond the previous 50 and 200 item truncation boundaries', async () => {
    const f = fixture();
    for (let index = 0; index < 205; index += 1)
      await f.skills.createSkill({
        tenantId: TENANT,
        key: `catalog-${index}`,
        name: `Skill ${index}`,
        actor: ACTOR
      });
    expect(await f.skills.listSkills(TENANT)).toHaveLength(205);
    expect(await f.skills.listSkills(TENANT, 50)).toHaveLength(50);
  });

  it('refuses nonexistent or cross-tenant use facts and filters by principal before limit', async () => {
    const f = fixture();
    await expect(
      f.service.recordUse({
        tenantId: TENANT,
        principalUserId: ACTOR,
        skillId: 'missing',
        useKind: 'discovered',
        dedupeKey: 'missing'
      })
    ).rejects.toMatchObject({ code: 'skill_not_found' });
    const local = await f.skills.createSkill({
      tenantId: TENANT,
      key: 'facts',
      name: 'Facts',
      actor: ACTOR
    });
    for (const user of [ACTOR, 'other'])
      await f.service.recordUse({
        tenantId: TENANT,
        principalUserId: user,
        skillId: local.id,
        useKind: 'discovered',
        dedupeKey: user
      });
    expect(
      await f.service.listUseFacts(TENANT, { principalUserId: ACTOR, limit: 1 })
    ).toMatchObject([{ principalUserId: ACTOR }]);
    await expect(
      f.service.recordUse({
        tenantId: 'foreign',
        principalUserId: ACTOR,
        skillId: local.id,
        useKind: 'discovered',
        dedupeKey: 'foreign'
      })
    ).rejects.toMatchObject({ code: 'skill_not_found' });
  });

  it('same remote version with different bytes refuses hub_source_conflict and creates nothing', async () => {
    const f = fixture();
    const preview = await f.service.preview(PREVIEW_INPUT);
    f.hub.swapBytes({
      ...PARTS,
      'word-processor/references/catalog.json': ENCODER.encode('{"key":"changed"}')
    });
    await expect(confirmBy(f, { acquisitionId: preview.record.id })).rejects.toMatchObject({
      code: 'hub_source_conflict'
    });
    const failed = await f.service.status(TENANT, preview.record.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.failure?.code).toBe('hub_source_conflict');
    await expect(f.skills.getSkill(TENANT, { key: SKILL_KEY })).rejects.toMatchObject({
      code: 'skill_not_found'
    });
    expect(f.sink!.puts).toEqual([]);
    expect(f.publications.captures).toEqual([]);
  });

  it('a declared digest that does not match the bytes refuses before any record exists', async () => {
    const f = fixture({
      hub: new ScriptedHub({ declaredDigest: `sha256:${'f'.repeat(64)}` })
    });
    await expect(f.service.preview(PREVIEW_INPUT)).rejects.toMatchObject({
      code: 'hub_digest_mismatch'
    });
    expect(f.hub.calls.verifyDeclared).toBe(1);
    expect(await f.hubStore.listAcquisitions(TENANT, {})).toEqual([]);
  });

  it('re-installing the same fingerprint reuses the existing revision (linkExisting)', async () => {
    const f = fixture();
    const first = await installOnce(f);
    const preview2 = await f.service.preview(PREVIEW_INPUT);
    expect(preview2.alreadyInstalled?.id).toBe(first.installed.id);
    expect(preview2.record.findings.some((finding) => finding.code === 'already_installed')).toBe(
      true
    );
    const second = await confirmBy(f, { acquisitionId: preview2.record.id });
    expect(second.status).toBe('linked');
    expect(second.localSkillId).toBe(first.installed.localSkillId);
    expect(second.localRevisionId).toBe(first.installed.localRevisionId);
    expect(second.publicationDigest).toBe(first.installed.publicationDigest);
    // No duplicate publication: the prior one was resolved and reused.
    expect(f.publications.captures).toHaveLength(1);
    expect(f.publications.resolves.map((resolve) => resolve.digest)).toEqual([
      first.installed.publicationDigest
    ]);
    expect(f.sink!.puts).toHaveLength(3);
    expect(f.hub.calls.packageArchive).toBe(4); // preview+confirm, twice
  });

  it('a package missing its declared entry previews failed and never confirms', async () => {
    const f = fixture({
      hub: new ScriptedHub({
        parts: { 'word-processor/references/catalog.json': CATALOG_BYTES }
      })
    });
    const preview = await f.service.preview(PREVIEW_INPUT);
    expect(preview.record.status).toBe('failed');
    expect(preview.record.installable).toBe(false);
    expect(preview.record.failure?.code).toBe('hub_entry_invalid');
    await expect(confirmBy(f, { acquisitionId: preview.record.id })).rejects.toMatchObject({
      code: 'hub_import_failed'
    });
  });

  it('a missing entry refuses while a community repackaging directory preserves the original name', async () => {
    // Root-level SKILL.md: nothing lies inside an entry directory.
    const root = fixture({
      hub: new ScriptedHub({
        parts: { SKILL_MD: ENTRY_BYTES, 'references/catalog.json': CATALOG_BYTES },
        entryPath: SKILL_MD
      })
    });
    const rootPreview = await root.service.preview(PREVIEW_INPUT);
    expect(rootPreview.record.status).toBe('failed');
    expect(rootPreview.record.failure?.code).toBe('hub_entry_invalid');

    // Community publication directories are not the upstream instruction identity.
    const mismatch = fixture({
      hub: new ScriptedHub({
        parts: { 'word-procesor/SKILL.md': ENTRY_BYTES },
        entryPath: 'word-procesor/SKILL.md'
      })
    });
    const mismatchPreview = await mismatch.service.preview(PREVIEW_INPUT);
    expect(mismatchPreview.record.status).toBe('previewed');
    expect(mismatchPreview.record.installable).toBe(true);
    expect(mismatchPreview.record.entryContentDigest).toBe(ENTRY_DIGEST);
  });

  it('community protocol: an ENTRY DIRECTORY declaration installs end to end (P1-02)', async () => {
    // The hub declares entryPath = its slug directory ('community.event-kit');
    // the real archive entry is the SKILL.md inside it, and the standard
    // skill name adapts the dotted slug to 'community-event-kit'.
    const f = fixture({
      hub: new ScriptedHub({ parts: COMMUNITY_PARTS, entryPath: 'community.event-kit' })
    });
    const preview = await f.service.preview(PREVIEW_INPUT);
    expect(preview.record.status).toBe('previewed');
    expect(preview.record.installable).toBe(true);
    expect(preview.record.entryContentDigest).toBe(hubArchiveDigest(COMMUNITY_ENTRY_BYTES));
    expect(preview.entryHead).toContain('community-event-kit');
    expect(preview.files.map((file) => file.path)).toEqual([
      'SKILL.md',
      'references/checklist.json'
    ]);
    const installed = await confirmBy(f, { acquisitionId: preview.record.id });
    expect(installed.status).toBe('installed');
    const skill = await f.skills.getSkill(TENANT, { key: SKILL_KEY });
    expect(skill.id).toBe(installed.localSkillId);
    // Catalog presentation is independent of the immutable archive's standard name.
    expect(skill.name).toEqual('word-processor');
    expect(skill.latestRevisionId).toBe(installed.localRevisionId);
  });

  it('community protocol: a trailing slash on the entry directory installs the same', async () => {
    const f = fixture({
      hub: new ScriptedHub({ parts: COMMUNITY_PARTS, entryPath: 'community.event-kit/' })
    });
    const preview = await f.service.preview(PREVIEW_INPUT);
    expect(preview.record.status).toBe('previewed');
    expect(preview.record.installable).toBe(true);
    expect((await confirmBy(f, { acquisitionId: preview.record.id })).status).toBe('installed');
  });

  it('community protocol: invalid standard names refuse while valid original names survive repackaging', async () => {
    // A dotted name violates the standard skill name grammar outright.
    const dotted = fixture({
      hub: new ScriptedHub({
        parts: {
          'community.event-kit/SKILL.md': ENCODER.encode(
            [
              '---',
              'name: community.event-kit',
              'description: 活动策划技能，生成方案。',
              '---',
              '',
              '# Event Kit',
              '',
              '生成活动方案。'
            ].join('\n')
          )
        },
        entryPath: 'community.event-kit'
      })
    });
    const dottedPreview = await dotted.service.preview(PREVIEW_INPUT);
    expect(dottedPreview.record.status).toBe('failed');
    expect(dottedPreview.record.failure?.code).toBe('hub_entry_invalid');

    // The community slug is independent of the original standard skill name.
    const unrelated = fixture({
      hub: new ScriptedHub({
        parts: { 'community.event-kit/SKILL.md': ENTRY_BYTES },
        entryPath: 'community.event-kit'
      })
    });
    const unrelatedPreview = await unrelated.service.preview(PREVIEW_INPUT);
    expect(unrelatedPreview.record.status).toBe('previewed');
    expect(unrelatedPreview.record.entryContentDigest).toBe(ENTRY_DIGEST);

    // A declared directory with no matching archive entry is still a miss.
    const missing = fixture({
      hub: new ScriptedHub({
        parts: { 'other-event-kit/SKILL.md': COMMUNITY_ENTRY_BYTES },
        entryPath: 'community.event-kit'
      })
    });
    const missingPreview = await missing.service.preview(PREVIEW_INPUT);
    expect(missingPreview.record.status).toBe('failed');
    expect(missingPreview.record.failure?.code).toBe('hub_entry_invalid');
  });

  it('refuses malformed requests: bad asset id, empty version, confirm without id or token', async () => {
    const f = fixture();
    await expect(
      f.service.preview({ ...PREVIEW_INPUT, remoteAssetId: 'not-a-hub-id' })
    ).rejects.toMatchObject({ code: 'hub_invalid_request' });
    await expect(f.service.preview({ ...PREVIEW_INPUT, version: '  ' })).rejects.toMatchObject({
      code: 'hub_invalid_request'
    });
    await expect(f.service.confirm({ tenantId: TENANT, actorUserId: ACTOR })).rejects.toMatchObject(
      { code: 'hub_invalid_request' }
    );
    expect(await f.hubStore.listAcquisitions(TENANT, {})).toEqual([]);
  });

  it('without an artifact plane acquisition fails closed, but use facts keep working', async () => {
    const f = fixture({ sink: null });
    await expect(f.service.preview(PREVIEW_INPUT)).rejects.toMatchObject({
      code: 'hub_artifact_unavailable'
    });
    const local = await f.skills.createSkill({
      tenantId: TENANT,
      key: 'no-artifacts',
      name: 'No artifacts',
      actor: ACTOR
    });
    // Use facts never store bytes — they survive the missing artifact plane.
    await expect(
      f.service.recordUse({
        tenantId: TENANT,
        principalUserId: ACTOR,
        skillId: local.id,
        useKind: 'read',
        dedupeKey: 'hub:read:unbound:srev_any0000001'
      })
    ).resolves.toBe('created');
  });

  it('use facts: applied requires the pinned revision, duplicates replay, ownership is hub-only', async () => {
    const f = fixture();
    const local = await f.skills.createSkill({
      tenantId: TENANT,
      key: 'contract.review',
      name: 'Contract review',
      actor: ACTOR
    });
    // A locally authored skill is not hub-sourced.
    await expect(f.service.acquisitionOfSkill(TENANT, local.id)).resolves.toBeNull();

    const { installed } = await installOnce(f);
    const owner = await f.service.acquisitionOfSkill(TENANT, installed.localSkillId!);
    expect(owner?.id).toBe(installed.id);
    expect(owner?.status).toBe('installed');

    await expect(
      f.service.recordUse({
        tenantId: TENANT,
        principalUserId: ACTOR,
        skillId: installed.localSkillId!,
        useKind: 'applied',
        dedupeKey: 'hub:applied:run_missing_revision'
      })
    ).rejects.toMatchObject({ code: 'hub_invalid_request' });

    const dedupeKey = `hub:applied:run_usefacts01:${installed.localRevisionId}`;
    await expect(
      f.service.recordUse({
        tenantId: TENANT,
        principalUserId: ACTOR,
        runId: 'run_usefacts01',
        skillId: installed.localSkillId!,
        revisionId: installed.localRevisionId!,
        publicationDigest: installed.publicationDigest,
        entryContentDigest: installed.entryContentDigest,
        useKind: 'applied',
        dedupeKey
      })
    ).resolves.toBe('created');
    await expect(
      f.service.recordUse({
        tenantId: TENANT,
        principalUserId: ACTOR,
        runId: 'run_usefacts01',
        skillId: installed.localSkillId!,
        revisionId: installed.localRevisionId!,
        useKind: 'applied',
        dedupeKey
      })
    ).resolves.toBe('replayed');

    const facts = await f.service.listUseFacts(TENANT, { skillId: installed.localSkillId! });
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      tenantId: TENANT,
      principalUserId: ACTOR,
      runId: 'run_usefacts01',
      skillId: installed.localSkillId,
      revisionId: installed.localRevisionId,
      publicationDigest: installed.publicationDigest,
      entryContentDigest: installed.entryContentDigest,
      useKind: 'applied',
      dedupeKey
    });
  });

  it('listInstalled joins the local skill view for the installed receipts', async () => {
    const f = fixture();
    const { installed } = await installOnce(f);
    const rows = await f.service.listInstalled(TENANT);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.record.id).toBe(installed.id);
    expect(rows[0]?.skill).toMatchObject({
      id: installed.localSkillId,
      key: SKILL_KEY,
      name: 'word-processor',
      status: 'active'
    });
    expect(rows[0]?.revision).toEqual({
      id: installed.localRevisionId,
      status: 'ready',
      revoked: false
    });
  });

  it('keeps a valid installed pin after a newer revision and reports its own revocation', async () => {
    const f = fixture();
    const { installed } = await installOnce(f);
    const calls = { ...f.hub.calls };
    const newer = await f.skills.recordNeedsResolution({
      tenantId: TENANT,
      skillId: installed.localSkillId!,
      sourceDigest: PACKAGE_DIGEST,
      reasonCodes: ['test-unresolved'],
      actor: ACTOR
    });
    expect(newer.id).not.toBe(installed.localRevisionId);
    expect((await f.service.listInstalled(TENANT))[0]?.revision).toEqual({
      id: installed.localRevisionId,
      status: 'ready',
      revoked: false
    });
    await f.skills.revokeRevision({
      tenantId: TENANT,
      revisionId: installed.localRevisionId!,
      reasonCode: 'test-revoked',
      actor: ACTOR
    });
    expect((await f.service.listInstalled(TENANT))[0]?.revision?.revoked).toBe(true);
    expect(f.hub.calls).toEqual(calls);
    expect((await f.service.status(TENANT, installed.id))?.localRevisionId).toBe(
      installed.localRevisionId
    );
  });

  it('returns missing pins as unavailable and propagates storage failures', async () => {
    const f = fixture();
    const { installed } = await installOnce(f);
    await f.hubStore.updateAcquisition(TENANT, installed.id, {
      localRevisionId: 'missing-revision'
    });
    expect((await f.service.listInstalled(TENANT))[0]?.revision).toBeNull();
    const error = new Error('database unavailable');
    vi.spyOn(f.skills, 'getSkill').mockRejectedValueOnce(error);
    await expect(f.service.listInstalled(TENANT)).rejects.toBe(error);
  });
});
