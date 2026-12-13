/**
 * US09 (docs/plans/2026-09-29-unified-session-runtime-implementation.md):
 * immutable delivery manifests against a throwaway schema with 0164/0167
 * applied — digest verification against the resource authority at draft
 * time, reviewer approval, per-target execution receipts where 'unknown'
 * stays unknown (never bulk-failed), and downloads of REAL content bytes.
 *
 * Scenario map (runtime/UNIFIED-SESSION-ACCEPTANCE.md): W05/B03–B08
 * delivery half. The ResourceAuthority port's production implementations
 * are the artifacts/document services (covered by their own suites); here
 * it is an in-test authority holding REAL content bytes and sha256 digests
 * so the manifest protocol's honesty is what gets asserted.
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these;
 * the PG describes skip silently without .local/test-database.yaml.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  PgSessionAdmission,
  SqlSessionResourceStore,
  SessionDelivery,
  SessionService,
  type DeliveryChannel,
  type ResourceAuthority,
  type SessionActorRef,
  type SessionExecutionPort,
  pgSessionStore,
  type SqlSessionStore
} from '@keeco/session';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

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

const TENANT = 'tenant-delivery';
const scope = { tenantId: TENANT, workspaceId: 'ws-delivery' };
const ceiling = { tenantId: TENANT, workspaceId: 'ws-delivery' };
const owner: SessionActorRef = { type: 'human', id: 'u1', authorityCeiling: ceiling };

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

/** In-test resource authority holding REAL bytes with real sha256 digests. */
class MemoryAuthority implements ResourceAuthority {
  private readonly objects = new Map<string, { bytes: Uint8Array; digest: string }>();
  put(resourceId: string, versionRef: string, bytes: Uint8Array): { digest: string } {
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    this.objects.set(`${resourceId}@${versionRef}`, { bytes, digest });
    return { digest };
  }
  async describe(input: { tenantId: string; resourceId: string; versionRef: string }) {
    const object = this.objects.get(`${input.resourceId}@${input.versionRef}`);
    return object ? { digest: object.digest, contentLength: object.bytes.byteLength } : null;
  }
  async read(input: { tenantId: string; resourceId: string; versionRef: string }) {
    const object = this.objects.get(`${input.resourceId}@${input.versionRef}`);
    if (!object) throw new Error(`unknown version ${input.resourceId}@${input.versionRef}`);
    return object.bytes;
  }
}

interface ChannelResult {
  outcome: 'succeeded' | 'failed' | 'unknown';
  externalKey?: string;
  evidenceRef?: string;
}
const channel = (result: ChannelResult): DeliveryChannel => ({ deliver: async () => result });

interface Setup {
  sessionId: string;
  deliveries: SessionDelivery;
  authority: MemoryAuthority;
  store: SqlSessionStore;
}

async function setup(pool: Pool, channels: ReadonlyMap<string, DeliveryChannel>): Promise<Setup> {
  const store = pgSessionStore(pool);
  const admission = new PgSessionAdmission(pool);
  const sessions = new SessionService({ store, admission, execution: new NullPort() });
  const authority = new MemoryAuthority();
  const deliveries = new SessionDelivery({
    store,
    deliveries: new SqlSessionResourceStore(postgresEngine(pool, { detached: true })),
    authority,
    channels
  });
  const credential = await sessions.createDraft(TENANT, owner);
  const started = await sessions.submit(scope, owner, {
    submissionToken: credential.submissionToken,
    text: 'start',
    kind: 'context'
  });
  if (!started.ok) throw new Error(`submit failed: ${started.code}`);
  return { sessionId: started.sessionId, deliveries, authority, store };
}

async function addMember(
  store: SqlSessionStore,
  sessionId: string,
  role: 'reviewer' | 'editor' | 'viewer',
  principalId: string
) {
  await store.addMembership({
    sessionId,
    tenantId: TENANT,
    principalType: 'human',
    principalId,
    role,
    historyGrant: false,
    historyFromInputSeq: 1,
    now: new Date()
  });
}

const member = (id: string): SessionActorRef => ({ type: 'human', id, authorityCeiling: ceiling });
const TARGETS = [
  { targetId: 't-mail', kind: 'email' as const, destination: 'ops@example.com' },
  { targetId: 't-site', kind: 'publish' as const, destination: 'site/news' }
];

describePg('US09 delivery manifests (PG twin)', () => {
  it('keeps delivery turn provenance separate from its visibility floor', async () => {
    const pool = await freshSchema('session_delivery_turn');
    const { sessionId, deliveries, authority } = await setup(pool, new Map());
    await pool.query('UPDATE sessions SET next_input_seq=5 WHERE id=$1', [sessionId]);
    const { digest } = authority.put('report', 'v1', new TextEncoder().encode('turn three'));
    const draft = await deliveries.draft(scope, owner, sessionId, {
      items: [{ resourceId: 'report', versionRef: 'v1', digest }],
      targets: TARGETS,
      sourceInputSeq: 1,
      answeringInputSeq: 3
    });
    if (draft.outcome !== 'drafted') throw new Error('draft refused');
    expect(
      await new SqlSessionResourceStore(postgresEngine(pool, { detached: true })).getManifest(
        scope,
        draft.manifest.manifestId
      )
    ).toMatchObject({ sourceInputSeq: 1, answeringInputSeq: 3 });
    const event = await pool.query(
      "SELECT payload FROM session_events WHERE session_id=$1 AND type='delivery.drafted'",
      [sessionId]
    );
    expect(event.rows[0].payload).toMatchObject({ sourceInputSeq: 1, answeringInputSeq: 3 });
  });

  it('refuses drafts that pin unknown versions or mismatched digests', async () => {
    const pool = await freshSchema('session_delivery');
    const { sessionId, deliveries, authority } = await setup(pool, new Map());
    const { digest } = authority.put('report', 'v1', new TextEncoder().encode('quarterly numbers'));

    const unknown = await deliveries.draft(scope, owner, sessionId, {
      items: [{ resourceId: 'report', versionRef: 'v-missing', digest }],
      targets: TARGETS
    });
    expect(unknown.outcome).toBe('refused');
    if (unknown.outcome === 'refused') expect(unknown.code).toBe('invalid_request');

    const mismatch = await deliveries.draft(scope, owner, sessionId, {
      items: [{ resourceId: 'report', versionRef: 'v1', digest: `sha256:${'0'.repeat(64)}` }],
      targets: TARGETS
    });
    expect(mismatch.outcome).toBe('refused');
    if (mismatch.outcome === 'refused') expect(mismatch.code).toBe('digest_mismatch');

    const rows = await pool.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM session_delivery_manifests'
    );
    expect(Number(rows.rows[0]!.count)).toBe(0);
  });

  it('gates approval to reviewers and refuses execution before approval', async () => {
    const pool = await freshSchema('session_delivery');
    const { sessionId, deliveries, authority, store } = await setup(pool, new Map());
    const { digest } = authority.put('report', 'v1', new TextEncoder().encode('body'));
    await addMember(store, sessionId, 'editor', 'u-edit');
    await addMember(store, sessionId, 'reviewer', 'u-rev');

    const drafted = await deliveries.draft(scope, owner, sessionId, {
      items: [{ resourceId: 'report', versionRef: 'v1', digest }],
      targets: TARGETS
    });
    if (drafted.outcome !== 'drafted') throw new Error('draft failed');

    const byEditor = await deliveries.approve(scope, member('u-edit'), drafted.manifest.manifestId);
    expect(byEditor.outcome).toBe('refused');
    if (byEditor.outcome === 'refused') expect(byEditor.code).toBe('permission_denied');

    const notApproved = await deliveries.execute(scope, drafted.manifest.manifestId, 't-mail');
    expect(notApproved.outcome).toBe('not_approved');

    const byReviewer = await deliveries.approve(
      scope,
      member('u-rev'),
      drafted.manifest.manifestId
    );
    expect(byReviewer.outcome).toBe('approved');
    if (byReviewer.outcome === 'approved') expect(byReviewer.manifest.status).toBe('approved');
    const again = await deliveries.approve(scope, member('u-rev'), drafted.manifest.manifestId);
    expect(again.outcome).toBe('not_pending');
  });

  it('executes each (manifest, target) once; unknown stays unknown, failing dominates', async () => {
    const pool = await freshSchema('session_delivery');
    const channels = new Map<string, DeliveryChannel>([
      [
        'email',
        channel({ outcome: 'succeeded', externalKey: 'mail-42', evidenceRef: 'smtp://log/42' })
      ],
      ['publish:t-site', channel({ outcome: 'unknown', evidenceRef: 'job://pending-9' })],
      ['release', channel({ outcome: 'failed', evidenceRef: 'err://refused' })]
    ]);
    const { sessionId, deliveries, authority } = await setup(pool, channels);
    const { digest } = authority.put('report', 'v2', new TextEncoder().encode('final body'));
    const drafted = await deliveries.draft(scope, owner, sessionId, {
      items: [{ resourceId: 'report', versionRef: 'v2', digest }],
      targets: [...TARGETS, { targetId: 't-rel', kind: 'release' as const, destination: 'rel/2.0' }]
    });
    if (drafted.outcome !== 'drafted') throw new Error('draft failed');
    const manifestId = drafted.manifest.manifestId;
    expect((await deliveries.approve(scope, owner, manifestId)).outcome).toBe('approved');

    const mail = await deliveries.execute(scope, manifestId, 't-mail');
    expect(mail.outcome).toBe('delivered');
    if (mail.outcome === 'delivered') expect(mail.manifest.status).toBe('executing');
    const replay = await deliveries.execute(scope, manifestId, 't-mail');
    expect(replay.outcome).toBe('already_executed');

    // Unknown channel outcome: the receipt records unknown — the manifest
    // is PARTIAL, not failed; recovery decides later, never this protocol.
    const site = await deliveries.execute(scope, manifestId, 't-site');
    expect(site.outcome).toBe('delivered');
    if (site.outcome === 'delivered') {
      expect(site.manifest.status).toBe('executing');
      const receipt = site.manifest.receipts.find((r) => r.targetId === 't-site');
      expect(receipt?.outcome).toBe('unknown');
    }
    const release = await deliveries.execute(scope, manifestId, 't-rel');
    expect(release.outcome).toBe('delivered');
    if (release.outcome === 'delivered') {
      expect(release.manifest.status).toBe('failed');
      expect(release.manifest.receipts).toHaveLength(3);
    }
  });

  it('completes when every receipt succeeds; downloads return the REAL bytes', async () => {
    const pool = await freshSchema('session_delivery');
    const channels = new Map<string, DeliveryChannel>([
      ['email', channel({ outcome: 'succeeded', externalKey: 'mail-7' })],
      ['publish', channel({ outcome: 'succeeded', externalKey: 'post-7' })]
    ]);
    const { sessionId, deliveries, authority, store } = await setup(pool, channels);
    await addMember(store, sessionId, 'viewer', 'u-view');
    const body = new TextEncoder().encode('导出的真实内容 — real bytes, not a stub');
    const { digest } = authority.put('export', 'v9', body);
    const drafted = await deliveries.draft(scope, owner, sessionId, {
      items: [{ resourceId: 'export', versionRef: 'v9', digest }],
      targets: TARGETS
    });
    if (drafted.outcome !== 'drafted') throw new Error('draft failed');
    const manifestId = drafted.manifest.manifestId;
    expect((await deliveries.approve(scope, owner, manifestId)).outcome).toBe('approved');
    for (const target of TARGETS) {
      expect((await deliveries.execute(scope, manifestId, target.targetId)).outcome).toBe(
        'delivered'
      );
    }
    const final = await pool.query<{ status: string }>(
      'SELECT status FROM session_delivery_manifests WHERE id = $1',
      [manifestId]
    );
    expect(final.rows[0]!.status).toBe('completed');

    // Viewer holds session.read: download is allowed and returns the bytes
    // the authority actually stores, digest-pinned to the manifest item.
    const download = await deliveries.download(scope, member('u-view'), manifestId, 'export');
    if (download.outcome !== 'content') throw new Error('download failed');
    expect(Buffer.from(download.bytes).toString('utf8')).toBe(
      '导出的真实内容 — real bytes, not a stub'
    );
    expect(download.digest).toBe(digest);

    // A non-member gets 'not_found', not 'refused': download gates through
    // the same member read as get() (null for outsiders), so an outsider
    // cannot even distinguish a valid manifest id from an invalid one — the
    // denial reveals no existence oracle.
    const outsider = await deliveries.download(scope, member('u-none'), manifestId, 'export');
    expect(outsider.outcome).toBe('not_found');
  });
});
