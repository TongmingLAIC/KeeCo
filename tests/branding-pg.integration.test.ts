import { createHash } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import {
  BrandingService,
  createBrandingPlugin,
  type BrandingActor,
  type BrandingAuditWriter,
  type BrandingPermissionPort,
  type BrandingServiceDeps,
  type UpdateProfileCommand
} from '@keeco/branding';
import { postgresEngine } from '@keeco/storage';
import { SqlBranding } from '../apps/api/src/storage/branding-store.js';
import { describeP21a, openP21aDatabase, type P21aDatabase } from './helpers/p21a-pg.js';

/**
 * P21a round 2 — the Branding PostgreSQL path against a REAL database, in an
 * exclusive throwaway schema (see helpers/p21a-pg.ts): jsonb story-line
 * round-trips with hostile content, the revision contract (first upload
 * pins 1, replace increments), transactional rollback of failed writes,
 * host resolution and FK misses, persistence across pool replacement, and
 * plugin disposal waiting for a genuinely open transaction.
 */

const FIXED_NOW = new Date('2026-01-01T00:00:00Z');
const ACTOR: BrandingActor = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  ipAddress: '127.0.0.1',
  userAgent: 'vitest'
};
const allowPort: BrandingPermissionPort = { authorize: async () => 'allow' };

/** Real 1×1 PNG (valid CRCs). */
const REAL_PNG = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  )
);
const REAL_PNG_SHA256 = createHash('sha256').update(REAL_PNG).digest('hex');

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = -1;
  for (const byte of bytes) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff]!;
  return (crc ^ -1) >>> 0;
}

const be32 = (value: number): number[] => [
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff
];

/** Minimal IHDR-only PNG, the replacement payload (differs from REAL_PNG). */
function makePng(width: number, height: number): Uint8Array {
  const ihdr = new Uint8Array(13);
  ihdr.set(be32(width), 0);
  ihdr.set(be32(height), 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const chunk = Uint8Array.from([...Buffer.from('IHDR'), ...ihdr]);
  return Uint8Array.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...be32(13),
    ...chunk,
    ...be32(crc32(chunk))
  ]);
}

class FailingAudit implements BrandingAuditWriter {
  async record(): Promise<void> {
    throw new Error('audit write failed');
  }
}

const profileCommand = (over: Partial<UpdateProfileCommand> = {}): UpdateProfileCommand => ({
  companyName: 'Acme',
  companyShortName: 'Acme',
  productName: 'Acme Platform',
  productShortName: 'Acme',
  loginCardSubtitle: 'Welcome',
  loginStoryLines: ['Line one', 'Line two'],
  adminTitle: 'Acme Admin',
  appTitle: 'Acme',
  defaultLocale: 'zh-CN',
  themeColor: '#7c3aed',
  copyrightText: '© 2026 Acme',
  supportEmail: 'support@acme.example.com',
  supportUrl: 'https://acme.example.com/support',
  privacyUrl: 'https://acme.example.com/privacy',
  termsUrl: 'https://acme.example.com/terms',
  icpNumber: '',
  ...over
});

const brandingOn = (pool: P21aDatabase['pool']): SqlBranding =>
  new SqlBranding(postgresEngine(pool, { detached: true }));

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Poll a condition with a wall-clock deadline. A bare setImmediate spin gives
 * a real database round-trip (connect + BEGIN + UPDATE through the Docker
 * port forward) almost no time to land, so turn-counted spins are racy on
 * slower machines; the deadline keeps the intent without the flake.
 */
const until = async (condition: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await tick();
};

async function auditCount(pool: P21aDatabase['pool']): Promise<number> {
  const result = await pool.query<{ n: string }>('SELECT count(*) AS n FROM branding_audit_log');
  return Number(result.rows[0]!.n);
}

describeP21a('branding PostgreSQL persistence (exclusive schema)', () => {
  let db: P21aDatabase | undefined;
  afterEach(async () => {
    const closing = db;
    db = undefined;
    if (closing) await closing.close();
  });

  async function database(): Promise<P21aDatabase> {
    if (!db) db = await openP21aDatabase();
    return db;
  }

  function makeService(
    pool: P21aDatabase['pool'],
    over: Partial<BrandingServiceDeps> = {}
  ): BrandingService {
    const branding = brandingOn(pool);
    return new BrandingService({
      store: branding,
      transactor: branding,
      audit: branding,
      hostResolver: branding,
      permission: allowPort,
      now: () => FIXED_NOW,
      ...over
    });
  }

  it('serves the seeded profile and round-trips hostile story lines through jsonb', async () => {
    const harness = await database();
    const service = makeService(harness.pool);
    const seeded = await service.publicProfile('localhost:8443');
    expect(seeded.fallback).toBe(false);
    expect(seeded.profile.companyName).toBe('KeeCo');
    expect(seeded.profile.loginStoryLines).toHaveLength(10);
    expect(seeded.profile.loginStoryLines[0]).toBe('每一程，都从一束微光启航');

    // Interior newlines, quotes, backslashes, tabs and CJK — content a text[]
    // round-trip would corrupt through the array-literal parser.
    const hostile = [
      '中文品牌故事——第一行',
      '她说"你好"，还有 \'单引号\'',
      'back\\slash and embedded newline\nkeeps going',
      'tab\tseparated',
      '「引号」与半角"混合"'
    ];
    const updated = await service.updateProfile(
      'default',
      ACTOR,
      profileCommand({
        companyName: '同明来智能',
        loginStoryLines: hostile
      })
    );
    expect(updated.loginStoryLines).toEqual(hostile);
    expect(updated.revision).toBe(2);

    // Read-after-update through a fresh store: exactly what was written.
    const reread = await brandingOn(harness.pool).getProfile('default');
    expect(reread.loginStoryLines).toEqual(hostile);
    expect(reread.companyName).toBe('同明来智能');
    expect(reread.revision).toBe(2);

    // A second write replaces the array wholesale.
    const rewritten = await service.updateProfile(
      'default',
      ACTOR,
      profileCommand({
        loginStoryLines: ['另一行']
      })
    );
    expect(rewritten.loginStoryLines).toEqual(['另一行']);
    expect(rewritten.revision).toBe(3);

    // The empty array (service requires 1..12 lines; the store contract does
    // not) survives the jsonb column and its CHECKs.
    const store = brandingOn(harness.pool);
    const emptied = await store.updateProfile(
      'default',
      profileCommand({ loginStoryLines: [] }),
      ACTOR.userId
    );
    expect(emptied.loginStoryLines).toEqual([]);
    expect((await store.getProfile('default')).loginStoryLines).toEqual([]);
  });

  it('pins revision 1 on the first upload and increments on replace (bytes exact)', async () => {
    const harness = await database();
    const service = makeService(harness.pool);
    const first = await service.uploadAsset('default', ACTOR, {
      slot: 'logo',
      declaredContentType: 'image/png',
      content: REAL_PNG
    });
    // Regression: the INSERT pins revision 1 explicitly (column has no
    // DEFAULT in the store contract path).
    expect(first).toMatchObject({ slot: 'logo', revision: 1, byteSize: REAL_PNG.byteLength });

    const replacement = makePng(2, 2);
    const second = await service.uploadAsset('default', ACTOR, {
      slot: 'logo',
      declaredContentType: 'image/png',
      content: replacement
    });
    expect(second.revision).toBe(2);
    expect(second.byteSize).toBe(replacement.byteLength);

    const stored = await brandingOn(harness.pool).getAsset('default', 'logo');
    expect(stored.revision).toBe(2);
    expect(stored.sha256).toBe(createHash('sha256').update(replacement).digest('hex'));
    expect([...stored.content]).toEqual([...replacement]);
    // The profile projection carries the current asset metadata.
    expect((await brandingOn(harness.pool).getProfile('default')).assets.logo).toMatchObject({
      revision: 2,
      contentType: 'image/png'
    });
  });

  it('rolls back a failed replace entirely: original bytes, revision and audit intact', async () => {
    const harness = await database();
    const good = makeService(harness.pool);
    await good.uploadAsset('default', ACTOR, {
      slot: 'logo',
      declaredContentType: 'image/png',
      content: REAL_PNG
    });
    const failing = makeService(harness.pool, { audit: new FailingAudit() });
    await expect(
      failing.uploadAsset('default', ACTOR, {
        slot: 'logo',
        declaredContentType: 'image/png',
        content: makePng(2, 2)
      })
    ).rejects.toThrow('audit write failed');

    const survivor = await brandingOn(harness.pool).getAsset('default', 'logo');
    expect(survivor.revision).toBe(1);
    expect(survivor.sha256).toBe(REAL_PNG_SHA256);
    expect([...survivor.content]).toEqual([...REAL_PNG]);
    expect(await auditCount(harness.pool)).toBe(1); // only the successful upload
  });

  it('rolls back a profile update when the audit insert fails', async () => {
    const harness = await database();
    const failing = makeService(harness.pool, { audit: new FailingAudit() });
    await expect(
      failing.updateProfile('default', ACTOR, profileCommand({ companyName: 'X' }))
    ).rejects.toThrow('audit write failed');
    const after = await brandingOn(harness.pool).getProfile('default');
    expect(after.companyName).toBe('KeeCo'); // seed untouched
    expect(after.revision).toBe(1);
    expect(await auditCount(harness.pool)).toBe(0);
  });

  it('resolves the seeded localhost host and falls back to the default host', async () => {
    const harness = await database();
    const service = makeService(harness.pool);
    const viaName = await service.publicProfile('localhost:8443');
    expect(viaName.fallback).toBe(false);
    expect(viaName.profile.companyName).toBe('KeeCo');
    const unknown = await service.publicProfile('unknown.example.com');
    expect(unknown.fallback).toBe(false); // default-host fallback, not the built-in profile
    expect(unknown.profile.profileKey).toBe('platform-default');
    expect((await service.manageProfile('', ACTOR)).companyName).toBe('KeeCo');
  });

  it('maps a login-host foreign-key miss to conflict (parity of the known-host check)', async () => {
    const harness = await database();
    const service = makeService(harness.pool);
    await expect(
      service.uploadAsset('host-unknown', ACTOR, {
        slot: 'logo',
        declaredContentType: 'image/png',
        content: REAL_PNG
      })
    ).rejects.toMatchObject({ kind: 'conflict', code: 'branding_host_unavailable' });
    expect(await auditCount(harness.pool)).toBe(0);
    expect((await brandingOn(harness.pool).getProfile('default')).assets).toEqual({});
  });

  it('keeps committed rows after the pool is closed and a new service reads them', async () => {
    const harness = await database();
    const service = makeService(harness.pool);
    await service.updateProfile('default', ACTOR, profileCommand({ companyName: '持久化品牌' }));
    await service.uploadAsset('default', ACTOR, {
      slot: 'logo',
      declaredContentType: 'image/png',
      content: REAL_PNG
    });
    await harness.pool.end();

    const reopened = await harness.reopen();
    const store = brandingOn(reopened);
    const profile = await store.getProfile('default');
    expect(profile.companyName).toBe('持久化品牌');
    expect(profile.revision).toBe(2);
    expect(profile.assets.logo).toMatchObject({ revision: 1, byteSize: REAL_PNG.byteLength });
    expect([...(await store.getAsset('default', 'logo')).content]).toEqual([...REAL_PNG]);
    expect(await auditCount(reopened)).toBe(2);
  });

  it('plugin dispose waits for an in-flight delayed PostgreSQL transaction', async () => {
    const harness = await database();
    const real = brandingOn(harness.pool);
    let releaseGate: (() => void) | undefined;
    const gated: BrandingAuditWriter = {
      record: async (entry, tx) => {
        await new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        await real.record(entry, tx); // same transaction: commits with it
      }
    };
    const ctx = new Context();
    const fiber = ctx.plugin(
      createBrandingPlugin({
        store: real,
        transactor: real,
        audit: gated,
        hostResolver: real,
        permission: allowPort,
        now: () => FIXED_NOW
      }),
      { uploadRateLimit: 5, uploadRateWindowMs: 60_000 }
    );
    await fiber;
    const service = ctx.branding.branding;

    const inFlight = service.updateProfile(
      'default',
      ACTOR,
      profileCommand({
        companyName: '延迟提交品牌'
      })
    );
    await until(() => releaseGate !== undefined);
    expect(releaseGate).toBeDefined(); // the UPDATE has run inside the open transaction

    // REAL-transaction proof: a second connection still sees the committed
    // pre-transaction state while the writer sits in the gate.
    const observer = await harness.reopen();
    const before = await brandingOn(observer).getProfile('default');
    expect(before.companyName).toBe('KeeCo');
    expect(before.revision).toBe(1);

    const disposing = fiber.dispose();
    await until(() => service.closed);
    expect(service.closed).toBe(true);
    let settled = false;
    void disposing.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    for (let turn = 0; turn < 10; turn += 1) await tick();
    expect(settled).toBe(false); // disposal is waiting for the in-flight write

    releaseGate!();
    await disposing;
    await expect(inFlight).resolves.toMatchObject({ revision: 2 });
    const after = await brandingOn(observer).getProfile('default');
    expect(after.companyName).toBe('延迟提交品牌');
    expect(await auditCount(observer)).toBe(1); // mutation AND audit committed together
    await expect(service.manageProfile('default', ACTOR)).rejects.toMatchObject({
      kind: 'unavailable',
      code: 'branding_unavailable'
    });
  });
});
