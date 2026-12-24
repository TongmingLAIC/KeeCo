/**
 * Skill Hub REST surface (apps/api/src/skill-hub.ts) over injected ports —
 * no PG, no network: the route contract only.
 * - permission gates: anonymous 401, reader 403 on acquisition writes;
 * - unconfigured hub: honest 404 hub_source_not_configured (both planes);
 * - search joins the local installed index by remoteAssetId;
 * - the filesystem route strips the download URL — the browser never
 *   receives upstream links;
 * - acquisition preview/confirm wire shape (token only on preview,
 *   integrity derived from sourceKind), status 404, installed listing;
 * - error mapping: hub_artifact_unavailable 503, hub_source_conflict 409,
 *   SkillError 404/400, unknown failures 503 hub_unavailable;
 * - credentials: format validation, sealed writer, masked preview only —
 *   the plaintext key is never echoed; 503 without a writer;
 * - use facts: read-side filters are forwarded (bounded), the client may
 *   attest discovery only — read/applied are backend-recorded evidence.
 *
 * WRITTEN, NOT RUN — executed in the unified verification phase.
 */
import { describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  SkillError,
  SkillHubError,
  type HubAcquisitionRecord,
  type SkillHubAcquisitionService,
  type SkillHubClient
} from '@keeco/skills';
import { registerSkillHubRoutes, type SkillHubRouteOptions } from '../apps/api/src/skill-hub.js';

const ADMIN = 'usr_admin01';
const READER = 'usr_reader01';
const ASSET_ID = '0196e5f0-9abc-7abc-8def-0123456789ab';
const OTHER_ASSET_ID = '0196e5f1-9abc-7abc-8def-0123456789ab';
const DOWNLOAD_URL = 'https://linkee.ac.cn/community/word-processor/download.zip';

function record(overrides: Partial<HubAcquisitionRecord> = {}): HubAcquisitionRecord {
  return {
    id: 'acq_0000000001',
    token: 'tok_preview00000000000001',
    tenantId: 'local',
    actorUserId: ADMIN,
    sourceKey: 'community',
    remoteAssetId: ASSET_ID,
    publishSource: 'community',
    requestedVersion: '1.2.0',
    actualVersion: '1.2.0',
    archiveDigest: `sha256:${'a'.repeat(64)}`,
    manifestDigest: null,
    entryContentDigest: null,
    sourceKind: 'url',
    sourceUrl: DOWNLOAD_URL,
    finalUrl: DOWNLOAD_URL,
    fetchedAt: '2026-10-01T00:00:00.000Z',
    inspectionVersion: 1,
    findings: [],
    status: 'previewed',
    failure: null,
    installable: true,
    localSkillId: null,
    localRevisionId: null,
    publicationDigest: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...overrides
  };
}

interface AcquisitionState {
  calls: {
    preview: number;
    confirm: number;
    status: number;
    listInstalled: number;
    listUseFacts: number;
    recordUse: number;
  };
  lastUseFactFilter: unknown;
  lastRecordUse: unknown;
  recordUseResults: ('created' | 'replayed')[];
  statusRecord: HubAcquisitionRecord | null;
  previewError: unknown;
  installedRevision: { id: string; status: 'ready' | 'needs_resolution'; revoked: boolean } | null;
  olderInstalled: boolean;
}

function makeAcquisitions(): { service: SkillHubAcquisitionService; state: AcquisitionState } {
  const state: AcquisitionState = {
    calls: { preview: 0, confirm: 0, status: 0, listInstalled: 0, listUseFacts: 0, recordUse: 0 },
    lastUseFactFilter: undefined,
    lastRecordUse: undefined,
    recordUseResults: ['created', 'replayed'],
    // Mirrors the real service: status() answers null for an unknown id (the
    // route turns that into 404), so the seeded record rides here.
    statusRecord: record(),
    previewError: null,
    installedRevision: { id: 'srev_installed1', status: 'ready', revoked: false },
    olderInstalled: false
  };
  const service = {
    async previewPublic(input: { tenantId: string; actorUserId: string }) {
      return [await this.preview(input)];
    },
    async preview(input: { tenantId: string; actorUserId: string }) {
      state.calls.preview += 1;
      if (state.previewError) throw state.previewError;
      return {
        record: record({ tenantId: input.tenantId, actorUserId: input.actorUserId }),
        entryHead: '---\nname: word-processor',
        files: [
          {
            path: 'SKILL.md',
            kind: 'instruction',
            sizeBytes: 42,
            digest: `sha256:${'b'.repeat(64)}`
          }
        ],
        alreadyInstalled: null
      };
    },
    async confirm() {
      state.calls.confirm += 1;
      return record({
        status: 'installed',
        localSkillId: 'skl_installed01',
        localRevisionId: 'srev_installed1',
        publicationDigest: `sha256:${'c'.repeat(64)}`
      });
    },
    async status() {
      state.calls.status += 1;
      return state.statusRecord;
    },
    async listInstalled() {
      state.calls.listInstalled += 1;
      const rows = [
        {
          record: record({
            status: 'installed',
            localSkillId: 'skl_installed01',
            localRevisionId: 'srev_installed1'
          }),
          skill: {
            id: 'skl_installed01',
            key: `linkee.community.${ASSET_ID}`,
            name: 'word-processor',
            status: 'active'
          },
          revision: state.installedRevision
        }
      ];
      if (!state.olderInstalled) return rows;
      const current = rows[0]!;
      return [
        ...rows,
        {
          ...current,
          record: {
            ...current.record,
            id: 'acq_older0001',
            actualVersion: '1.0.0',
            localRevisionId: 'srev_older001',
            createdAt: '2026-09-01T00:00:00.000Z'
          },
          revision: { id: 'srev_older001', status: 'ready', revoked: false }
        }
      ];
    },
    async listUseFacts(_tenantId: string, filter: unknown) {
      state.calls.listUseFacts += 1;
      state.lastUseFactFilter = filter;
      return [
        {
          id: 'huf_0000000001',
          tenantId: 'local',
          principalUserId: ADMIN,
          sessionId: null,
          inputId: null,
          runId: 'run_hubfacts01',
          callId: null,
          skillId: 'skl_installed01',
          revisionId: 'srev_installed1',
          publicationDigest: null,
          entryContentDigest: null,
          referenceDigests: [],
          useKind: 'applied',
          dedupeKey: 'hub:applied:run_hubfacts01:srev_installed1',
          createdAt: '2026-10-01T00:00:00.000Z'
        }
      ];
    },
    async recordUse(input: unknown) {
      state.calls.recordUse += 1;
      state.lastRecordUse = input;
      return state.recordUseResults.shift() ?? 'created';
    }
  };
  return { service: service as unknown as SkillHubAcquisitionService, state };
}

function makeHubClient(): {
  client: SkillHubClient;
  calls: { search: number; filesystem: number };
} {
  const calls = { search: 0, filesystem: 0 };
  const client = {
    listSources: () => [{ key: 'community', origin: 'https://linkee.ac.cn' }],
    async search(sourceKey: string, filter: Record<string, unknown>) {
      calls.search += 1;
      expect(sourceKey).toBe('community');
      expect(filter['queryInfo']).toBe('word');
      return {
        page: 1,
        rows: 20,
        total: 2,
        items: [
          { remoteAssetId: ASSET_ID, name: 'word-processor', latestVersion: '1.2.0' },
          { remoteAssetId: OTHER_ASSET_ID, name: 'spreadsheet', latestVersion: '0.9.0' }
        ]
      };
    },
    async detail(sourceKey: string, remoteAssetId: string) {
      return { sourceKey, remoteAssetId, name: 'word-processor', latestVersion: '1.2.0' };
    },
    async filesystem(sourceKey: string, remoteAssetId: string, version: string) {
      calls.filesystem += 1;
      return {
        sourceKey,
        remoteAssetId,
        version,
        publishSource: 'community',
        entryPath: 'word-processor/SKILL.md',
        metadata: {},
        originUrl: 'https://linkee.ac.cn/community/word-processor',
        files: [{ path: 'word-processor/SKILL.md', bytes: 420 }],
        download: { kind: 'url', url: DOWNLOAD_URL, digest: null, bytes: null },
        fetchedAt: '2026-10-01T00:00:00.000Z',
        stale: false
      };
    },
    async filePreview() {
      return {
        path: 'word-processor/SKILL.md',
        content: '---\nname: word-processor',
        reason: undefined
      };
    }
  };
  return { client: client as unknown as SkillHubClient, calls };
}

interface Harness {
  app: FastifyInstance;
  hub: { client: SkillHubClient | null; calls: { search: number; filesystem: number } };
  acquisitions: { service: SkillHubAcquisitionService | null; state: AcquisitionState };
  credentials: { saved: { sourceKey: string; apiKey: string }[]; masked: string };
  actor: string | null;
}

async function harness(
  overrides: {
    unconfigured?: boolean;
    withoutCredentialWriter?: boolean;
    community?: SkillHubRouteOptions['community'];
  } = {}
): Promise<Harness> {
  const app = Fastify({ logger: false });
  const hub = makeHubClient();
  const acquisitions = makeAcquisitions();
  const credentials = {
    saved: [] as { sourceKey: string; apiKey: string }[],
    masked: 'linkee_live_…3f2a'
  };
  const writer: SkillHubRouteOptions['credentialWriter'] = {
    async save(tenantId: string, sourceKey: string, apiKey: string) {
      expect(tenantId).toBe('local');
      credentials.saved.push({ sourceKey, apiKey });
    },
    async remove() {
      return true;
    },
    async preview() {
      return credentials.masked;
    }
  };
  const h: Harness = {
    app,
    hub: { client: hub.client, calls: hub.calls },
    acquisitions: {
      service: acquisitions.service,
      state: acquisitions.state
    },
    credentials,
    actor: READER
  };
  registerSkillHubRoutes(app, {
    clientFor: () => (overrides.unconfigured ? null : hub.client),
    acquisitionsFor: () => (overrides.unconfigured ? null : acquisitions.service),
    ...(overrides.community ? { community: overrides.community } : {}),
    credentialWriter: overrides.withoutCredentialWriter ? null : writer,
    authorize: (actor, permission) =>
      Promise.resolve(permission !== 'workspace.content.manage' || actor.userId === ADMIN),
    resolveActor: () => (h.actor ? { tenantId: 'local', userId: h.actor } : null)
  });
  await app.ready();
  return h;
}

describe('skill hub REST surface (route contract, in-memory ports)', () => {
  it('blocks direct community skill discovery when the account is not connected', async () => {
    const h = await harness({ community: async () => null });
    try {
      const itemPath = '/api/v1/skills/hub/community/items/' + ASSET_ID;
      const responses = await Promise.all([
        h.app.inject({
          method: 'POST',
          url: '/api/v1/skills/hub/search',
          payload: { sourceKey: 'community', queryInfo: 'word' }
        }),
        h.app.inject({ url: itemPath }),
        h.app.inject({ url: itemPath + '/filesystem?version=1.2.0' }),
        h.app.inject({ url: itemPath + '/file?version=1.2.0&path=SKILL.md' })
      ]);
      expect(responses.map((response) => response.statusCode)).toEqual([403, 403, 403, 403]);
      expect(h.hub.calls).toEqual({ search: 0, filesystem: 0 });
    } finally {
      await h.app.close();
    }
  });

  it('gates authentication and skill-management permissions per surface', async () => {
    const h = await harness();
    h.actor = null;
    const anonymous = await h.app.inject({ method: 'GET', url: '/api/v1/skills/hub/sources' });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toMatchObject({ error: { code: 'skill_unauthorized' } });
    // A reader may search…
    h.actor = READER;
    const search = await h.app.inject({
      method: 'POST',
      url: '/api/v1/skills/hub/search',
      payload: { sourceKey: 'community', queryInfo: 'word' }
    });
    expect(search.statusCode).toBe(200);
    // …but acquisition writes need workspace.content.manage.
    const preview = await h.app.inject({
      method: 'POST',
      url: '/api/v1/skills/hub/acquisitions/preview',
      payload: { sourceKey: 'community', remoteAssetId: ASSET_ID, version: '1.2.0' }
    });
    expect(preview.statusCode).toBe(403);
    expect(preview.json()).toMatchObject({ error: { code: 'skill_forbidden' } });
    expect(h.acquisitions.state.calls.preview).toBe(0);
  });

  it('answers 404 hub_source_not_configured when either plane is unconfigured', async () => {
    const h = await harness({ unconfigured: true });
    h.actor = ADMIN;
    const sources = await h.app.inject({ method: 'GET', url: '/api/v1/skills/hub/sources' });
    expect(sources.statusCode).toBe(404);
    expect(sources.json()).toMatchObject({ error: { code: 'hub_source_not_configured' } });
    const preview = await h.app.inject({
      method: 'POST',
      url: '/api/v1/skills/hub/acquisitions/preview',
      payload: { sourceKey: 'community', remoteAssetId: ASSET_ID, version: '1.2.0' }
    });
    expect(preview.statusCode).toBe(404);
    expect(preview.json()).toMatchObject({ error: { code: 'hub_source_not_configured' } });
  });

  it('reports missing discovery sources while preserving local acquisition access', async () => {
    const h = await harness();
    h.actor = ADMIN;
    h.hub.client!.listSources = () => [];
    try {
      const sources = await h.app.inject({ method: 'GET', url: '/api/v1/skills/hub/sources' });
      expect(sources.statusCode).toBe(404);
      expect(sources.json()).toMatchObject({ error: { code: 'hub_source_not_configured' } });
      const installed = await h.app.inject({ method: 'GET', url: '/api/v1/skills/hub/installed' });
      expect(installed.statusCode).toBe(200);
      expect(h.acquisitions.state.calls.listInstalled).toBe(1);
    } finally {
      await h.app.close();
    }
  });

  it('lists configured sources and searches with the local installed index joined', async () => {
    const h = await harness();
    h.actor = READER;
    const sources = await h.app.inject({ method: 'GET', url: '/api/v1/skills/hub/sources' });
    expect(sources.statusCode).toBe(200);
    expect(sources.json()).toEqual({
      data: [{ key: 'community', origin: 'https://linkee.ac.cn', tokenSettingsUrl: null }]
    });

    const search = await h.app.inject({
      method: 'POST',
      url: '/api/v1/skills/hub/search',
      payload: { sourceKey: 'community', queryInfo: 'word' }
    });
    expect(search.statusCode).toBe(200);
    const items = search.json().data.items;
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      remoteAssetId: ASSET_ID,
      installed: { skillId: 'skl_installed01', revisionId: 'srev_installed1', version: '1.2.0' }
    });
    expect(items[1]).toMatchObject({ remoteAssetId: OTHER_ASSET_ID, installed: null });
    expect(h.acquisitions.state.calls.listInstalled).toBe(1);
    // Invalid search bodies refuse without touching the hub.
    const invalid = await h.app.inject({
      method: 'POST',
      url: '/api/v1/skills/hub/search',
      payload: { sourceKey: '', queryInfo: 'x' }
    });
    expect(invalid.statusCode).toBe(400);
    expect(h.hub.calls.search).toBe(1);
  });

  it.each([
    { id: 'srev_installed1', status: 'ready', revoked: true },
    { id: 'srev_installed1', status: 'needs_resolution', revoked: false },
    { id: 'foreign-revision', status: 'ready', revoked: false },
    null
  ] as const)(
    'does not advertise unavailable pins as usable in discovery: %j',
    async (revision) => {
      const h = await harness();
      h.actor = READER;
      h.acquisitions.state.installedRevision = revision;
      const search = await h.app.inject({
        method: 'POST',
        url: '/api/v1/skills/hub/search',
        payload: { sourceKey: 'community', queryInfo: 'word' }
      });
      expect(search.statusCode).toBe(200);
      expect(search.json().data.items[0].installed).toBeNull();
      const detail = await h.app.inject({ url: `/api/v1/skills/hub/community/items/${ASSET_ID}` });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().data.installed).toBeNull();
    }
  );

  it('keeps the newest usable installation in discovery when older versions remain installed', async () => {
    const h = await harness();
    h.actor = READER;
    h.acquisitions.state.olderInstalled = true;
    const detail = await h.app.inject({ url: `/api/v1/skills/hub/community/items/${ASSET_ID}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().data.installed).toEqual({
      skillId: 'skl_installed01',
      revisionId: 'srev_installed1',
      version: '1.2.0'
    });
  });

  it('does not borrow another source installation for the same remote identifier', async () => {
    const h = await harness();
    h.actor = READER;
    const detail = await h.app.inject({ url: `/api/v1/skills/hub/other-source/items/${ASSET_ID}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().data.installed).toBeNull();
  });

  it('serves the filesystem view with the download URL stripped', async () => {
    const h = await harness();
    h.actor = READER;
    const missingVersion = await h.app.inject({
      method: 'GET',
      url: `/api/v1/skills/hub/community/items/${ASSET_ID}/filesystem`
    });
    expect(missingVersion.statusCode).toBe(400);
    expect(missingVersion.json()).toMatchObject({ error: { code: 'hub_invalid_request' } });

    const view = await h.app.inject({
      method: 'GET',
      url: `/api/v1/skills/hub/community/items/${ASSET_ID}/filesystem?version=1.2.0`
    });
    expect(view.statusCode).toBe(200);
    const body = view.json().data;
    expect(body.download).toEqual({ kind: 'url', digest: null, bytes: null });
    expect(JSON.stringify(body)).not.toContain(DOWNLOAD_URL);
    expect(body.entryPath).toBe('word-processor/SKILL.md');
    expect(h.hub.calls.filesystem).toBe(1);
  });

  it('reviews a package URL without exposing a token or confirming installation', async () => {
    const h = await harness();
    const preview = () =>
      h.app.inject({
        method: 'POST',
        url: '/api/v1/skills/hub/public/preview',
        payload: { url: `https://linkee.ac.cn/api/skills/package?id=${ASSET_ID}&version=1.2.0` }
      });
    expect((await preview()).statusCode).toBe(403);
    h.actor = ADMIN;
    const [review] = (await preview()).json().data;
    expect(review.entryHead).toContain('word-processor');
    expect(review.files[0].path).toBe('SKILL.md');
    expect(review).not.toHaveProperty('token');
    const platform: SkillHubError['platform'] = {
      target: { operatingSystem: 'darwin', clientType: 'desktop' },
      compatibility: { operatingSystems: ['linux', 'win32'] }
    };
    h.acquisitions.state.previewError = new SkillHubError(
      'hub_incompatible_platform',
      'Unsupported',
      {
        platform
      }
    );
    const rejection = await preview();
    expect(rejection.statusCode).toBe(422);
    expect(rejection.json().error).toMatchObject({ code: 'hub_incompatible_platform', platform });
    expect(h.acquisitions.state.calls.confirm).toBe(0);
  });

  it('previews and confirms acquisitions with the exact wire contract', async () => {
    const h = await harness();
    h.actor = ADMIN;
    const badAsset = await h.app.inject({
      method: 'POST',
      url: '/api/v1/skills/hub/acquisitions/preview',
      payload: { sourceKey: 'community', remoteAssetId: 'not-a-hub-id', version: '1.2.0' }
    });
    expect(badAsset.statusCode).toBe(400);

    const preview = await h.app.inject({
      method: 'POST',
      url: '/api/v1/skills/hub/acquisitions/preview',
      payload: { sourceKey: 'community', remoteAssetId: ASSET_ID, version: '1.2.0' }
    });
    expect(preview.statusCode).toBe(201);
    const previewBody = preview.json().data;
    expect(previewBody).toMatchObject({
      id: 'acq_0000000001',
      token: 'tok_preview00000000000001',
      status: 'previewed',
      sourceKey: 'community',
      remoteAssetId: ASSET_ID,
      installable: true,
      // url-source snapshot: never claimed as declared provenance.
      integrity: 'snapshot'
    });
    expect(previewBody.entryHead).toContain('word-processor');
    expect(previewBody.files[0]).toMatchObject({ path: 'SKILL.md', kind: 'instruction' });

    const confirm = await h.app.inject({
      method: 'POST',
      url: '/api/v1/skills/hub/acquisitions',
      payload: { acquisitionId: 'acq_0000000001' }
    });
    expect(confirm.statusCode).toBe(201);
    const confirmBody = confirm.json().data;
    expect(confirmBody).toMatchObject({
      status: 'installed',
      localSkillId: 'skl_installed01',
      localRevisionId: 'srev_installed1'
    });
    // The token rides only the preview response, never later reads.
    expect('token' in confirmBody).toBe(false);

    const noReference = await h.app.inject({
      method: 'POST',
      url: '/api/v1/skills/hub/acquisitions',
      payload: {}
    });
    expect(noReference.statusCode).toBe(400);
  });

  it('serves acquisition status and the installed listing', async () => {
    const h = await harness();
    h.actor = READER;
    const status = await h.app.inject({
      method: 'GET',
      url: '/api/v1/skills/hub/acquisitions/acq_0000000001'
    });
    expect(status.statusCode).toBe(200);
    expect(status.json().data).toMatchObject({ id: 'acq_0000000001', status: 'previewed' });

    h.acquisitions.state.statusRecord = null;
    const missing = await h.app.inject({
      method: 'GET',
      url: '/api/v1/skills/hub/acquisitions/acq_missing0001'
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: 'hub_not_found' } });

    const installed = await h.app.inject({ method: 'GET', url: '/api/v1/skills/hub/installed' });
    expect(installed.statusCode).toBe(200);
    expect(installed.json().data).toEqual([
      {
        acquisitionId: 'acq_0000000001',
        sourceKey: 'community',
        remoteAssetId: ASSET_ID,
        version: '1.2.0',
        archiveDigest: `sha256:${'a'.repeat(64)}`,
        skill: {
          id: 'skl_installed01',
          key: `linkee.community.${ASSET_ID}`,
          name: 'word-processor',
          status: 'active'
        },
        revisionId: 'srev_installed1',
        revision: { id: 'srev_installed1', status: 'ready', revoked: false },
        publicationDigest: null,
        installedAt: '2026-10-01T00:00:00.000Z'
      }
    ]);
  });

  it('maps hub errors to honest status codes', async () => {
    const h = await harness();
    h.actor = ADMIN;
    const arm = async (error: unknown, expected: { status: number; code: string }) => {
      h.acquisitions.state.previewError = error;
      const response = await h.app.inject({
        method: 'POST',
        url: '/api/v1/skills/hub/acquisitions/preview',
        payload: { sourceKey: 'community', remoteAssetId: ASSET_ID, version: '1.2.0' }
      });
      expect(response.statusCode).toBe(expected.status);
      expect(response.json()).toMatchObject({ error: { code: expected.code } });
    };
    await arm(new SkillHubError('hub_artifact_unavailable', 'no artifact plane'), {
      status: 503,
      code: 'hub_artifact_unavailable'
    });
    await arm(new SkillHubError('hub_source_conflict', 'bytes changed'), {
      status: 409,
      code: 'hub_source_conflict'
    });
    await arm(new SkillHubError('hub_digest_mismatch', 'digest mismatch'), {
      status: 502,
      code: 'hub_digest_mismatch'
    });
    await arm(new SkillError('skill_not_found', 'no such skill'), {
      status: 404,
      code: 'skill_not_found'
    });
    await arm(new Error('unexpected'), { status: 503, code: 'hub_unavailable' });
  });

  it('stores credentials sealed, previews masked, never echoes plaintext', async () => {
    const h = await harness();
    h.actor = ADMIN;
    const invalid = await h.app.inject({
      method: 'PUT',
      url: '/api/v1/skills/hub/credentials',
      payload: { sourceKey: 'community', apiKey: 'short' }
    });
    expect(invalid.statusCode).toBe(400);

    const apiKey = 'linkee_live_9f3a2b7c8d1e4f5a6b7c8d9e0f1a2b3c';
    const saved = await h.app.inject({
      method: 'PUT',
      url: '/api/v1/skills/hub/credentials',
      payload: { sourceKey: 'community', apiKey }
    });
    expect(saved.statusCode).toBe(204);
    expect(h.credentials.saved).toEqual([{ sourceKey: 'community', apiKey }]);

    const previewed = await h.app.inject({
      method: 'GET',
      url: '/api/v1/skills/hub/credentials?sourceKey=community'
    });
    expect(previewed.statusCode).toBe(200);
    expect(previewed.json()).toEqual({
      data: { sourceKey: 'community', masked: 'linkee_live_…3f2a' }
    });
    expect(JSON.stringify(previewed.json())).not.toContain(apiKey);

    // Credential surfaces are write-gated too.
    h.actor = READER;
    const blocked = await h.app.inject({
      method: 'GET',
      url: '/api/v1/skills/hub/credentials?sourceKey=community'
    });
    expect(blocked.statusCode).toBe(403);
  });

  it('answers 503 hub_credential_unavailable without a credential writer', async () => {
    const h = await harness({ withoutCredentialWriter: true });
    h.actor = ADMIN;
    const put = await h.app.inject({
      method: 'PUT',
      url: '/api/v1/skills/hub/credentials',
      payload: { sourceKey: 'community', apiKey: 'linkee_live_9f3a2b7c8d1e4f5a6b7c8d9e0f1a2b3c' }
    });
    expect(put.statusCode).toBe(503);
    expect(put.json()).toMatchObject({ error: { code: 'hub_credential_unavailable' } });
  });

  it('only reports declared integrity when persisted hub declaration evidence exists', async () => {
    const h = await harness();
    h.acquisitions.state.statusRecord = record({ sourceKind: 'archive', declaredDigest: null });
    const snapshot = await h.app.inject({ url: '/api/v1/skills/hub/acquisitions/acq_0000000001' });
    expect(snapshot.json().data.integrity).toBe('snapshot');
    h.acquisitions.state.statusRecord = record({
      sourceKind: 'archive',
      declaredDigest: `sha256:${'a'.repeat(64)}`
    });
    const declared = await h.app.inject({ url: '/api/v1/skills/hub/acquisitions/acq_0000000001' });
    expect(declared.json().data.integrity).toBe('declared');
  });

  it('serves use facts with validated filters and blocks client-attested evidence', async () => {
    const h = await harness();
    h.actor = READER;
    const badKind = await h.app.inject({
      method: 'GET',
      url: '/api/v1/skills/hub/use-facts?useKind=executed'
    });
    expect(badKind.statusCode).toBe(400);
    const badLimit = await h.app.inject({
      method: 'GET',
      url: '/api/v1/skills/hub/use-facts?limit=1000'
    });
    expect(badLimit.statusCode).toBe(400);

    const facts = await h.app.inject({
      method: 'GET',
      url: '/api/v1/skills/hub/use-facts?skillId=skl_installed01&useKind=applied&limit=5'
    });
    expect(facts.statusCode).toBe(200);
    expect(h.acquisitions.state.lastUseFactFilter).toEqual({
      principalUserId: READER,
      skillId: 'skl_installed01',
      useKind: 'applied',
      limit: 5
    });
    expect(facts.json().data).toHaveLength(1);
    expect(facts.json().data[0]).toMatchObject({
      skillId: 'skl_installed01',
      revisionId: 'srev_installed1',
      runId: 'run_hubfacts01',
      useKind: 'applied'
    });

    // The client may attest discovery only.
    h.actor = ADMIN;
    const refused = await h.app.inject({
      method: 'POST',
      url: '/api/v1/skills/hub/use-facts',
      payload: { skillId: 'skl_installed01', useKind: 'read' }
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.message).toContain('discovery');
    expect(h.acquisitions.state.calls.recordUse).toBe(0);

    const discovered = await h.app.inject({
      method: 'POST',
      url: '/api/v1/skills/hub/use-facts',
      payload: { skillId: 'skl_installed01', sessionId: 'sess_hub000001' }
    });
    expect(discovered.statusCode).toBe(201);
    expect(discovered.json()).toEqual({ data: { result: 'created' } });
    expect(h.acquisitions.state.lastRecordUse).toMatchObject({
      tenantId: 'local',
      principalUserId: ADMIN,
      skillId: 'skl_installed01',
      sessionId: 'sess_hub000001',
      useKind: 'discovered',
      dedupeKey: `discovered:${ADMIN}:skl_installed01:sess_hub000001`
    });
    const replay = await h.app.inject({
      method: 'POST',
      url: '/api/v1/skills/hub/use-facts',
      payload: { skillId: 'skl_installed01', sessionId: 'sess_hub000001' }
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ data: { result: 'replayed' } });
  });
});
