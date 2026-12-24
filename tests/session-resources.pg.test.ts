import { recordedResultProducts } from '@keeco/plugins/composition/recorded-results';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { SqlGenuiStore } from '@keeco/genui';
import { GenuiSurfaces } from '@keeco/genui';
/**
 * US09 (docs/plans/2026-09-29-unified-session-runtime-implementation.md):
 * session resource relations against a throwaway schema with 0164/0167
 * applied — four distinct link lifecycles, unbind-never-rewrites, content
 * relation facts with dependency staleness, and validation snapshots.
 *
 * Scenario map (runtime/UNIFIED-SESSION-ACCEPTANCE.md): W05/B03–B08
 * resource half — bytes stay in the artifacts/document authorities; only
 * (resource_id, version_ref) relations land here.
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these;
 * the PG describes skip silently without .local/test-database.yaml.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import Fastify from 'fastify';
import {
  SessionResourceAuthority,
  SqlDocumentRevisionSource
} from '../packages/execution-plane/src/session-resource-authority.js';
import {
  SessionArtifacts,
  SqlSavingCallSource
} from '../packages/execution-plane/src/session-artifacts.js';
import { buildExecutionBinding, modelSemanticDigest } from '@keeco/agent-runtime';
import { registerSessionSurfaceRoutes } from '../apps/api/src/session-surfaces.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  PgSessionAdmission,
  SqlSessionResourceStore,
  SessionResources,
  SessionService,
  SessionItemProjection,
  reconcileSessionDocumentVersions,
  createSessionCallProvenance,
  type SessionActorRef,
  type SessionExecutionPort,
  pgSessionStore
} from '@keeco/session';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function freshSchema(prefix: string): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `${prefix}_${randomBytes(8).toString('hex')}`;
  const pool = createPool({ ...config.database, schema }, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  return pool;
}

const TENANT = 'tenant-res';
const scope = { tenantId: TENANT, workspaceId: 'ws-res' };
const owner: SessionActorRef = {
  type: 'human',
  id: 'u1',
  authorityCeiling: { tenantId: TENANT, workspaceId: 'ws-res' }
};

class NullPort implements SessionExecutionPort {
  async preflight() {
    return { ok: true as const };
  }
  async submitRun(input: { kind: 'advance' | 'steer' | 'queue' | 'context' }) {
    return input.kind === 'steer'
      ? { outcome: 'deferred' as const, reason: 'steer_run_input_adoption_pending' }
      : { outcome: 'created' as const, runId: `run-${input.kind}` };
  }
  async cancelRun() {
    return true;
  }
}

/** Per-ref digests the dependency-staleness suite pins its snapshots against. */
const DESCRIBED_DIGESTS: Record<string, string> = {
  'dataset@v1': 'd-dataset-v1',
  'dataset@v2': 'd-dataset-v2'
};

async function setup(pool: Pool) {
  const store = pgSessionStore(pool);
  const admission = new PgSessionAdmission(pool);
  const sessions = new SessionService({ store, admission, execution: new NullPort() });
  const resources = new SessionResources({
    store,
    resources: new SqlSessionResourceStore(postgresEngine(pool, { detached: true })),
    // The lifecycle/replay paths under test never fetch bytes; an authority
    // that describes every requested version (link records the digest) but
    // exposes no read keeps this suite hermetic.
    authority: {
      describe: async (request: { resourceId: string; versionRef: string }) => ({
        digest:
          DESCRIBED_DIGESTS[`${request.resourceId}@${request.versionRef}`] ??
          `sha256:${'0'.repeat(64)}`,
        contentLength: 0
      })
    }
  });
  const credential = await sessions.createDraft(TENANT, owner);
  const started = await sessions.submit(scope, owner, {
    submissionToken: credential.submissionToken,
    text: 'start',
    kind: 'context'
  });
  if (!started.ok) throw new Error(`submit failed: ${started.code}`);
  return { store, sessions, resources, sessionId: started.sessionId };
}

describePg('US09 session resources (PG twin)', () => {
  it('persists turn 3 independently of visibility floor 1 in links and surface events', async () => {
    const pool = await freshSchema('session_resource_turn');
    const { store, resources, sessionId } = await setup(pool);
    // Seed the independently assigned turn counter: turn 4 can already be queued.
    await pool.query('UPDATE sessions SET next_input_seq=5 WHERE id=$1', [sessionId]);
    await pool.query(
      `INSERT INTO agent_runs (id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,session_id,run_role) VALUES ('turn-run',$1,$2,'test','turn-run','turn-run','succeeded',$3,'{}','{}',1,'null','null',now(),now(),$4,'root')`,
      [
        TENANT,
        scope.workspaceId,
        { sessionContext: { sourceInputSeq: 1, answeringInputSeq: 3 } },
        sessionId
      ]
    );
    await pool.query(
      `INSERT INTO agent_calls (id,run_id,task_id,kind,status,capability_id,capability_version,input,idempotency_key,generation,side_effect,result,created_at,updated_at) VALUES ('turn-call','turn-run','task','tool','succeeded','test','1','{}','turn-call',1,'none','{}',now(),now())`
    );
    const provenance = createSessionCallProvenance(pool);
    expect(await provenance(scope, sessionId, 'turn-call')).toEqual({
      sourceInputSeq: 1,
      answeringInputSeq: 3
    });

    const linked = await resources.link(scope, owner, sessionId, {
      relation: 'artifact_delivery',
      resourceId: 'report',
      versionRef: 'v1',
      sourceRef: 'call:turn-three',
      audience: 'members',
      sourceInputSeq: 1,
      answeringInputSeq: 3
    });
    expect(linked).toMatchObject({
      outcome: 'linked',
      link: { sourceInputSeq: 1, answeringInputSeq: 3 }
    });
    const resourceStore = new SqlSessionResourceStore(postgresEngine(pool, { detached: true }));
    expect(await resourceStore.listLinks(scope, sessionId)).toMatchObject([
      { sourceInputSeq: 1, answeringInputSeq: 3 }
    ]);
    const surfaces = new GenuiSurfaces({
      store,
      surfaces: new SqlGenuiStore(postgresEngine(pool, { detached: true })),
      provenance
    });
    const surface = await surfaces.publish(scope, owner, sessionId, {
      surfaceId: 'turn-three',
      rendererKey: 'genui.v1',
      components: [{ component: 'text', text: 'Third turn' }],
      sourceCallId: 'turn-call'
    });
    expect(surface).toMatchObject({
      outcome: 'published',
      surface: { sourceInputSeq: 1, answeringInputSeq: 3 }
    });
    expect(
      await new SqlGenuiStore(postgresEngine(pool, { detached: true })).getSurface(
        scope,
        'turn-three'
      )
    ).toMatchObject({
      sourceInputSeq: 1,
      answeringInputSeq: 3
    });
    const events = await pool.query<{
      payload: { sourceInputSeq: number; answeringInputSeq: number };
    }>(
      "SELECT payload FROM session_events WHERE session_id=$1 AND type IN ('artifact.available','resource.linked','surface.published')",
      [sessionId]
    );
    expect(events.rows).toHaveLength(3);
    expect(
      events.rows.every(
        (event) => event.payload.sourceInputSeq === 1 && event.payload.answeringInputSeq === 3
      )
    ).toBe(true);
    await store.addMembership({
      sessionId,
      tenantId: TENANT,
      principalType: 'human',
      principalId: 'new-viewer',
      role: 'viewer',
      historyGrant: false,
      historyFromInputSeq: 2,
      now: new Date()
    });
    expect(await resources.list(scope, { type: 'human', id: 'new-viewer' }, sessionId)).toEqual([]);
    expect(await surfaces.get(scope, { type: 'human', id: 'new-viewer' }, 'turn-three')).toBeNull();
  });

  it('repairs committed artifact versions after interrupted delivery and preserves their visibility', async () => {
    const pool = await freshSchema('session_version_delivery');
    const { store, sessionId } = await setup(pool);
    const resourceStore = new SqlSessionResourceStore(postgresEngine(pool, { detached: true }));
    const resources = new SessionResources({
      store,
      resources: resourceStore,
      authority: new SessionResourceAuthority({
        documents: new SqlDocumentRevisionSource(postgresEngine(pool, { detached: true })),
        artifacts: null
      })
    });
    const digests: string[] = [];
    for (const version of [1, 2, 3]) {
      const content = Buffer.from(`# saved version ${version}`);
      const digest = createHash('sha256').update(content).digest('hex');
      digests[version] = digest;
      await pool.query(
        `INSERT INTO document_revisions (tenant_id,owner_user_id,document_id,version,content,content_digest,format,source_name)
         VALUES ($1,$2,'saved-doc',$3,$4,$5,'markdown','saved.md')`,
        [TENANT, owner.id, version, content, digest]
      );
    }
    for (const audience of ['members', 'owner'] as const) {
      await resources.link(scope, owner, sessionId, {
        relation: 'artifact_delivery',
        resourceId: 'document:saved-doc',
        versionRef: 'v1',
        sourceRef: `original:${audience}`,
        audience,
        sourceInputSeq: 1
      });
    }
    const commit = {
      resourceId: 'document:saved-doc',
      previousVersionRef: 'v1',
      versionRef: 'v2',
      digest: `sha256:${digests[2]}`,
      actor: owner,
      receiptRef: 'real-save-v2'
    };
    await expect(
      resources.projectCommittedVersion(scope, sessionId, {
        ...commit,
        digest: 'sha256:wrong'
      })
    ).rejects.toThrow('committed_version_not_authorized');
    const append = store.appendEvents.bind(store);
    const interrupted = vi.spyOn(store, 'appendEvents').mockImplementation(async (...args) => {
      if (args[2].some((event) => event.type === 'artifact.available'))
        throw new Error('interrupted after successor link');
      return append(...args);
    });
    await expect(resources.projectCommittedVersion(scope, sessionId, commit)).rejects.toThrow(
      'interrupted after successor link'
    );
    interrupted.mockRestore();
    // Both the supersedes receipt and successor link already exist. Repair
    // must still publish the missing artifact, then drain without duplicates.
    let remaining = -1;
    for (let pass = 0; pass < 5 && remaining !== 0; pass++)
      remaining = await reconcileSessionDocumentVersions({ pool, resources });
    expect(remaining).toBe(0);
    await Promise.all([
      resources.projectCommittedVersion(scope, sessionId, commit),
      resources.projectCommittedVersion(scope, sessionId, commit)
    ]);
    const links = await resourceStore.listLinks(scope, sessionId, {
      relation: 'artifact_delivery'
    });
    expect(links).toHaveLength(6);
    for (const versionRef of ['v1', 'v2', 'v3']) {
      expect(
        links
          .filter((link) => link.versionRef === versionRef)
          .map((link) => link.audience)
          .sort()
      ).toEqual(['members', 'owner']);
    }
    const events = await pool.query<{
      source_kind: string;
      audience: string;
      payload: { versionRef: string; sourceInputSeq: number };
    }>(
      `SELECT source_kind,audience,payload FROM session_events WHERE session_id=$1 AND type='artifact.available'`,
      [sessionId]
    );
    expect(events.rows).toHaveLength(6);
    expect(events.rows.filter((event) => event.payload.versionRef !== 'v1')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source_kind: 'document', audience: 'owner' })
      ])
    );
    expect(events.rows.every((event) => event.payload.sourceInputSeq === 1)).toBe(true);
    const edges = await pool.query<{ payload: { fromContentRef: string; toContentRef: string } }>(
      "SELECT payload FROM session_events WHERE session_id=$1 AND type='content.relation'",
      [sessionId]
    );
    // Recovery follows the committed revision chain. It must not repeatedly
    // supersede every historical version with every future version.
    expect(edges.rows).toHaveLength(4);
    expect(
      edges.rows.every(
        ({ payload }) =>
          Number(payload.fromContentRef.split('@v')[1]) ===
          Number(payload.toContentRef.split('@v')[1]) + 1
      )
    ).toBe(true);
    await new SessionItemProjection({ store }).advance(scope, sessionId);
    const items = await pool.query(
      `SELECT id FROM session_items WHERE session_id=$1 AND kind='artifact_version'`,
      [sessionId]
    );
    expect(items.rows).toHaveLength(6);
    const originalLinks = await pool.query<{
      payload: { versionRef: string; lastEventType: string };
    }>(
      "SELECT payload FROM session_items WHERE session_id=$1 AND kind='resource_notice' AND payload->>'lastEventType'='resource.linked'",
      [sessionId]
    );
    expect(originalLinks.rows.filter(({ payload }) => payload.versionRef === 'v1')).toHaveLength(2);
    const saved = await resources.read(scope, owner, sessionId, 'document:saved-doc', 'v3');
    expect(Buffer.from(saved!.bytes).toString()).toBe('# saved version 3');
    expect(saved!.digest).toBe(`sha256:${digests[3]}`);
    const latest = links.find((link) => link.versionRef === 'v3' && link.audience === 'owner')!;
    await resources.unlink(scope, owner, sessionId, latest.linkId);
    expect(await reconcileSessionDocumentVersions({ pool, resources })).toBe(0);
    expect(
      (await resourceStore.listLinks(scope, sessionId, { activeOnly: true })).some(
        (link) => link.linkId === latest.linkId
      )
    ).toBe(false);
  });

  it.each(['office.use', 'plugin.keeco-office'])(
    'serves authoritative %s filenames and pinned bytes, without disclosing unlinked or foreign versions',
    async (capability) => {
      const pool = await freshSchema('session_resource_files');
      const { store, sessionId } = await setup(pool);
      const authority = new SessionResourceAuthority({
        documents: new SqlDocumentRevisionSource(postgresEngine(pool, { detached: true })),
        artifacts: null
      });
      const resourceStore = new SqlSessionResourceStore(postgresEngine(pool, { detached: true }));
      const resources = new SessionResources({ store, resources: resourceStore, authority });
      const name = '真实产物.md';
      const bytes = Buffer.from('# 第一版\n保存的内容');
      const digest = createHash('sha256').update(bytes).digest('hex');
      for (const version of [1, 2]) {
        const content = version === 1 ? bytes : Buffer.from('# 第二版');
        await pool.query(
          `INSERT INTO document_revisions (tenant_id,owner_user_id,document_id,version,content,content_digest,format,source_name) VALUES ($1,$2,'doc', $3,$4,$5,'markdown',$6)`,
          [
            TENANT,
            owner.id,
            version,
            content,
            createHash('sha256').update(content).digest('hex'),
            name
          ]
        );
      }
      const model = {
        identifier: 'model',
        modelCatalogId: 'catalog',
        routeId: 'route-id',
        providerId: 'provider',
        routeProtocol: 'openai.chat' as const,
        upstreamModelId: 'model',
        providerBaseUrl: 'https://example.invalid'
      };
      const binding = buildExecutionBinding({
        principal: {
          ...scope,
          subject: { kind: 'user', id: owner.id },
          source: 'http-session',
          delegatedBy: null
        },
        agent: null,
        model: { ...model, semanticDigest: modelSemanticDigest(model) },
        tools: [
          {
            capability,
            capabilityVersion: '1',
            operations: capability === 'office.use' ? [] : ['create', 'transact'],
            plugin:
              capability === 'office.use'
                ? null
                : {
                    installationId: 'installed-office',
                    installationControlVersion: 1,
                    packageKey: 'keeco-office',
                    packageVersion: '1.1.0',
                    packageDigest: `sha256:${'a'.repeat(64)}`
                  }
          }
        ],
        skills: [],
        budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
        targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
        compilerVersion: 'execution-binding-compiler/v1'
      });
      for (const [id, status, operation, version, hash, role] of [
        ['saved', 'succeeded', 'create', 1, digest, 'root'],
        ['failed', 'failed', 'transact', 2, digest, 'root'],
        ['inspect', 'succeeded', 'inspect', 2, digest, 'root'],
        ['mismatch', 'succeeded', 'transact', 2, digest, 'root'],
        ['child', 'succeeded', 'create', 2, digest, 'child'],
        ['unauthorized-operation', 'succeeded', 'compose', 1, digest, 'root']
      ] as const) {
        await pool.query(
          `INSERT INTO agent_runs (id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,session_id,run_role,binding) VALUES ($1,$2,$3,'test',$1,$1,'succeeded',$4,'{}','{}',1,'null','null',now(),now(),$5,$6,$7)`,
          [
            id,
            TENANT,
            scope.workspaceId,
            { sessionContext: { sessionId, sourceInputSeq: 1 } },
            sessionId,
            role,
            binding
          ]
        );
        await pool.query(
          `INSERT INTO agent_calls (id,run_id,task_id,kind,status,capability_id,capability_version,input,idempotency_key,generation,side_effect,result,created_at,updated_at) VALUES ($1,$1,'task','tool',$2,$5,'1',$3,$1,1,'none',$4,now(),now())`,
          [id, status, { operation }, { documentId: 'doc', version, digest: hash }, capability]
        );
      }
      const projection = new SessionArtifacts(
        resources,
        authority,
        new SqlSavingCallSource(postgresEngine(pool)),
        recordedResultProducts
      );
      await projection.reconcile(scope, sessionId);
      await projection.reconcile(scope, sessionId);
      const links = await resources.list(scope, owner, sessionId, {
        relation: 'artifact_delivery'
      });
      expect(links).toHaveLength(capability === 'office.use' ? 2 : 1);
      expect(links).toContainEqual(
        expect.objectContaining({ sourceRef: 'call:saved', versionRef: 'v1' })
      );
      const app = Fastify();
      cleanup.push(() => app.close());
      registerSessionSurfaceRoutes(app, {
        resources,
        workspaceId: scope.workspaceId,
        resolveActor: (request) => ({
          tenantId: TENANT,
          userId: request.headers['x-user'] === 'other' ? 'other' : owner.id
        })
      });
      const base = `/api/v1/sessions/${sessionId}/resource-`;
      const query = '?resourceId=document%3Adoc&versionRef=v1';
      const metadata = await app.inject({ url: `${base}description${query}` });
      expect(metadata.statusCode).toBe(200);
      expect(metadata.json()).toEqual({
        name,
        mediaType: 'text/markdown',
        documentId: 'doc',
        documentVersion: 1,
        contentLength: bytes.length,
        digest: `sha256:${digest}`
      });
      const download = await app.inject({ url: `${base}content${query}` });
      expect(download.statusCode).toBe(200);
      expect(download.rawPayload).toEqual(bytes);
      expect(download.headers['content-disposition']).toBe(
        `attachment; filename*=UTF-8''${encodeURIComponent(name)}`
      );
      expect(download.headers['x-content-digest']).toBe(`sha256:${digest}`);
      for (const endpoint of ['description', 'content']) {
        expect(
          (await app.inject({ url: `${base}${endpoint}${query}`, headers: { 'x-user': 'other' } }))
            .statusCode
        ).toBe(404);
        expect(
          (await app.inject({ url: `${base}${endpoint}?resourceId=document%3Adoc&versionRef=v2` }))
            .statusCode
        ).toBe(404);
      }
      expect(
        await authority.describe({
          tenantId: 'foreign',
          actor: owner,
          resourceId: 'document:doc',
          versionRef: 'v1'
        })
      ).toBeNull();
    }
  );
  it('links the four lifecycles; unbinding never rewrites and replay dedups', async () => {
    const pool = await freshSchema('session_res');
    const { store, resources, sessionId } = await setup(pool);
    // US10: service principals act through session membership like any other
    // participant — the runtime and delivery services join as editors before
    // they can bind execution_read / artifact_delivery facts.
    for (const serviceId of ['runtime', 'delivery']) {
      await store.addMembership({
        sessionId,
        tenantId: TENANT,
        principalType: 'service',
        principalId: serviceId,
        role: 'editor',
        historyGrant: false,
        historyFromInputSeq: 1,
        now: new Date()
      });
    }
    const base = {
      relation: 'working_set' as const,
      resourceId: 'artifact-1',
      versionRef: 'v1',
      sourceRef: 'message:m1',
      audience: 'members' as const
    };
    const first = await resources.link(scope, owner, sessionId, base);
    expect(first.outcome).toBe('linked');
    const replay = await resources.link(scope, owner, sessionId, { ...base, linkId: 'other' });
    expect(replay.outcome).toBe('duplicate');

    const read = await resources.link(scope, { type: 'service', id: 'runtime' }, sessionId, {
      relation: 'execution_read',
      resourceId: 'artifact-1',
      versionRef: 'v1',
      sourceRef: 'call:c1',
      audience: 'members'
    });
    expect(read.outcome).toBe('linked');
    const delivery = await resources.link(scope, { type: 'service', id: 'delivery' }, sessionId, {
      relation: 'artifact_delivery',
      resourceId: 'artifact-1',
      versionRef: 'v2',
      sourceRef: 'delivery:dm1',
      audience: 'members'
    });
    expect(delivery.outcome).toBe('linked');

    const unlinked = await resources.unlink(
      scope,
      owner,
      sessionId,
      first.outcome === 'linked' ? first.link.linkId : ''
    );
    expect(unlinked.outcome).toBe('unlinked');
    const active = await resources.list(scope, owner, sessionId, { activeOnly: true });
    if (!Array.isArray(active)) throw new Error(active.message);
    expect(active.filter((l) => l.relation === 'working_set')).toHaveLength(0);
    // History survives: the unlinked row is still listable without the filter.
    const all = await resources.list(scope, owner, sessionId, { relation: 'working_set' });
    expect(all).toHaveLength(1);
    if (!Array.isArray(all)) throw new Error(all.message);
    expect(all[0]!.unlinkedAt).not.toBeNull();
    const persistence = new SqlSessionResourceStore(postgresEngine(pool, { detached: true }));
    const foreign = { tenantId: 'another-tenant' };
    expect(await persistence.listLinks(foreign, sessionId)).toEqual([]);
    if (read.outcome !== 'linked') throw new Error('execution read was not linked');
    expect(
      await persistence.unlinkLink(foreign, sessionId, read.link.linkId, new Date())
    ).toBeNull();
    expect(
      (await persistence.listLinks(scope, sessionId, { activeOnly: true })).some(
        (link) => link.linkId === read.link.linkId
      )
    ).toBe(true);
  });

  it('superseding a validated dependency flips dependents to stale, never deletes', async () => {
    const pool = await freshSchema('session_res');
    const { resources, sessionId } = await setup(pool);
    // Validation binds fixed versions already authorized into the session:
    // both the validated report and its pinned dataset dependency are linked
    // working-set resources before the verification is recorded.
    for (const [resourceId, versionRef, sourceRef] of [
      ['report', 'v3', 'message:m-report'],
      ['dataset', 'v1', 'message:m-dataset']
    ] as const) {
      const linked = await resources.link(scope, owner, sessionId, {
        relation: 'working_set',
        resourceId,
        versionRef,
        sourceRef,
        audience: 'members'
      });
      expect(linked.outcome).toBe('linked');
    }
    const recorded = await resources.recordValidation(scope, owner, sessionId, {
      resourceId: 'report',
      versionRef: 'v3',
      state: 'verified',
      validatedAgainst: [{ toContentRef: 'dataset@v1', digest: 'd-dataset-v1' }]
    });
    expect(recorded.outcome).toBe('recorded');

    const superseded = await resources.relate(scope, owner, sessionId, {
      relation: 'supersedes',
      fromContentRef: 'dataset@v2',
      toContentRef: 'dataset@v1',
      createdBy: 'human:u1',
      reason: 'corrected rows'
    });
    expect(superseded.outcome).toBe('recorded');
    if (superseded.outcome !== 'recorded') throw new Error(superseded.message);
    expect(superseded.staled).toBe(1);

    const after = await resources.validation(scope, sessionId, 'report', 'v3');
    expect(after?.state).toBe('stale');
    expect(after?.validatedAgainst).toEqual([
      { toContentRef: 'dataset@v1', digest: 'd-dataset-v1' }
    ]);
  });

  it('validation without a pinned dependency snapshot is refused; viewers cannot bind', async () => {
    const pool = await freshSchema('session_res');
    const { store, resources, sessionId } = await setup(pool);
    const refused = await resources.recordValidation(scope, owner, sessionId, {
      resourceId: 'report',
      versionRef: 'v4',
      state: 'verified',
      validatedAgainst: []
    });
    expect(refused.outcome).toBe('refused');

    await store.addMembership({
      sessionId,
      tenantId: TENANT,
      principalType: 'human',
      principalId: 'u-viewer',
      role: 'viewer',
      historyGrant: false,
      historyFromInputSeq: 1,
      now: new Date()
    });
    const bind = await resources.link(
      scope,
      { type: 'human', id: 'u-viewer', authorityCeiling: owner.authorityCeiling },
      sessionId,
      {
        relation: 'working_set',
        resourceId: 'artifact-9',
        versionRef: 'v1',
        sourceRef: 'message:m2',
        audience: 'members'
      }
    );
    expect(bind.outcome).toBe('refused');
    if (bind.outcome === 'refused') expect(bind.code).toBe('permission_denied');
  });
});
