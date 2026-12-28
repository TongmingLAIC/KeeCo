import { describe, expect, it } from 'vitest';
import { Context, type Fiber } from '@keeco/cordis';
import {
  ASSET_SLOTS,
  MAX_BACKGROUND_BYTES,
  MAX_FAVICON_BYTES,
  MAX_LOGO_BYTES,
  MemoryBrandingTransactor,
  StaticBrandingHostResolver,
  canonicalAssetContentType,
  createBrandingPlugin,
  defaultProfile,
  InMemoryBrandingAuditLog,
  InMemoryBrandingStore,
  normalizeHostname,
  validateAsset,
  BrandingError,
  BrandingService,
  normalizeAndValidateProfile,
  type AssetSlot,
  type BrandingAuditWriter,
  type BrandingHostResolver,
  type BrandingPermissionPort,
  type BrandingServiceDeps,
  type BrandingActor,
  type UpdateProfileCommand
} from '@keeco/branding';

/**
 * P21a Branding domain: asset policy bytes (positive AND negative fixtures),
 * authorization failure modes, dependency-honest writes (no mutation without
 * transactional audit), memory-transaction commit/rollback, host attribution,
 * the official Cordis plugin lifecycle, and profile validation.
 */

const FIXED_NOW = new Date('2026-01-01T00:00:00Z');
const ACTOR: BrandingActor = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  ipAddress: '127.0.0.1',
  userAgent: 'vitest'
};

const allowPort: BrandingPermissionPort = { authorize: async () => 'allow' };
const denyPort: BrandingPermissionPort = { authorize: async () => 'deny' };
const brokenPort: BrandingPermissionPort = {
  authorize: async () => {
    throw new Error('permission backend down');
  }
};

/** Real 1×1 PNG (valid CRCs). */
const REAL_PNG = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  )
);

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

/** Minimal IHDR-only PNG (DecodeConfig-level, like the legacy Go check). */
function makePng(
  width: number,
  height: number,
  options: { colorType?: number; bitDepth?: number; corruptCRC?: boolean } = {}
): Uint8Array {
  const ihdr = new Uint8Array(13);
  ihdr.set(be32(width), 0);
  ihdr.set(be32(height), 4);
  ihdr[8] = options.bitDepth ?? 8;
  ihdr[9] = options.colorType ?? 6;
  const chunk = Uint8Array.from([...Buffer.from('IHDR'), ...ihdr]);
  const crc = options.corruptCRC ? crc32(chunk) ^ 0xffff : crc32(chunk);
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
    ...be32(crc)
  ]);
}

interface JpegOptions {
  precision?: number;
  components?: number;
  lengthOverride?: number;
  truncate?: number;
  marker?: number;
  prefix?: number[];
}

/** SOI + optional prefix segment + one SOF segment. */
function makeJpeg(options: JpegOptions = {}): Uint8Array {
  const components = options.components ?? 1;
  const length = options.lengthOverride ?? 8 + 3 * components;
  const segment = [
    0xff,
    options.marker ?? 0xc0,
    (length >> 8) & 0xff,
    length & 0xff,
    options.precision ?? 8,
    0,
    1, // height
    0,
    1, // width
    components
  ];
  for (let index = 0; index < 3 * components; index += 1) segment.push(0x11);
  let bytes = Uint8Array.from([0xff, 0xd8, ...(options.prefix ?? []), ...segment]);
  if (options.truncate !== undefined) bytes = bytes.slice(0, options.truncate);
  return bytes;
}

/** APP0 segment carrying JFIF (length counts itself), to exercise the walk. */
const JFIF_PREFIX = [0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46];

const le16 = (value: number): number[] => [value & 0xff, (value >> 8) & 0xff];
const le24 = (value: number): number[] => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff];
const le32bytes = (value: number): number[] => [
  value & 0xff,
  (value >> 8) & 0xff,
  (value >> 16) & 0xff,
  (value >>> 24) & 0xff
];

function riff(
  chunk: string,
  chunkSize: number,
  payload: number[],
  riffSizeOverride?: number
): Uint8Array {
  const total = 12 + 8 + payload.length;
  const riffSize = riffSizeOverride ?? total - 8;
  return Uint8Array.from([
    ...Buffer.from('RIFF'),
    ...le32bytes(riffSize),
    ...Buffer.from('WEBP'),
    ...Buffer.from(chunk),
    ...le32bytes(chunkSize),
    ...payload
  ]);
}

function makeVp8l(width = 1, height = 1): Uint8Array {
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  return riff('VP8L', 5, [0x2f, ...le32bytes(bits)]);
}

function makeVp8x(width = 1, height = 1, chunkSize = 10): Uint8Array {
  return riff('VP8X', chunkSize, [0, 0, 0, 0, ...le24(width - 1), ...le24(height - 1)]);
}

function makeVp8(width = 1, height = 1): Uint8Array {
  return riff('VP8 ', 10, [
    0x30,
    0x01,
    0x00,
    0x9d,
    0x01,
    0x2a,
    ...le16(width & 0x3fff),
    ...le16(height & 0x3fff)
  ]);
}

/** One-entry ICO; width/height 0 mean 256 in the directory. */
function makeIco(
  width: number,
  height: number,
  options: { offsetOverride?: number } = {}
): Uint8Array {
  const payload = [0x89, 0x50, 0x4e, 0x47];
  const size = payload.length;
  const offset = options.offsetOverride ?? 22;
  return Uint8Array.from([
    0,
    0, // reserved
    1,
    0, // icon type
    1,
    0, // one directory entry
    width & 0xff,
    height & 0xff,
    0,
    0, // colors, reserved
    ...le16(1),
    ...le16(32),
    ...le32bytes(size),
    ...le32bytes(offset),
    ...payload
  ]);
}

const rejectsInvalid = (
  slot: AssetSlot,
  contentType: string,
  content: Uint8Array,
  why: string
): void => {
  it(`rejects ${why}`, () => {
    expect(() => validateAsset(slot, contentType, content)).toThrowError(BrandingError);
  });
};

describe('asset policy (bytes, positive and negative)', () => {
  it('accepts a real 1×1 PNG for the logo slot with exact dimensions', () => {
    const validated = validateAsset('logo', 'image/png', REAL_PNG);
    expect(validated).toMatchObject({
      contentType: 'image/png',
      width: 1,
      height: 1,
      byteSize: REAL_PNG.byteLength
    });
  });

  it('accepts header-built PNGs and enforces slot dimension bounds', () => {
    expect(validateAsset('logo', 'image/png', makePng(4096, 4096)).width).toBe(4096);
    expect(() => validateAsset('logo', 'image/png', makePng(4097, 1))).toThrowError(BrandingError);
    expect(validateAsset('favicon', 'image/png', makePng(512, 512)).height).toBe(512);
    expect(() => validateAsset('favicon', 'image/png', makePng(513, 1))).toThrowError(
      BrandingError
    );
    expect(validateAsset('login_background', 'image/png', makePng(8192, 4096)).width).toBe(8192);
    expect(() => validateAsset('login_background', 'image/png', makePng(8193, 1))).toThrowError(
      BrandingError
    );
    // Pixel-count bound: 4096×4097 exceeds the 16Mpx logo budget.
    expect(() => validateAsset('logo', 'image/png', makePng(4096, 4097))).toThrowError(
      BrandingError
    );
  });

  rejectsInvalid(
    'logo',
    'image/png',
    makePng(1, 1, { corruptCRC: true }),
    'a PNG with a bad IHDR CRC'
  );
  rejectsInvalid(
    'logo',
    'image/png',
    makePng(1, 1, { colorType: 1 }),
    'a PNG with an invalid color type'
  );
  rejectsInvalid(
    'logo',
    'image/png',
    makePng(1, 1, { bitDepth: 4, colorType: 6 }),
    'a bad bit-depth/color pair'
  );
  rejectsInvalid('logo', 'image/png', makePng(1, 1).slice(0, 32), 'a PNG truncated before the CRC');
  rejectsInvalid(
    'logo',
    'image/png',
    Uint8Array.from(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')),
    'SVG content declared as PNG'
  );
  rejectsInvalid('logo', 'image/jpeg', REAL_PNG, 'a PNG magic declared as JPEG');
  rejectsInvalid('logo', 'image/png', new Uint8Array(0), 'an empty body');

  it('enforces per-slot byte caps before any decode', () => {
    const oversizedLogo = new Uint8Array(MAX_LOGO_BYTES + 1);
    oversizedLogo.set(REAL_PNG.subarray(0, 8));
    expect(() => validateAsset('logo', 'image/png', oversizedLogo)).toThrowError(BrandingError);
    const oversizedFavicon = new Uint8Array(MAX_FAVICON_BYTES + 1);
    oversizedFavicon.set(REAL_PNG.subarray(0, 8));
    expect(() => validateAsset('favicon', 'image/png', oversizedFavicon)).toThrowError(
      BrandingError
    );
    expect(MAX_BACKGROUND_BYTES).toBe(5 * 1024 * 1024);
  });

  describe('JPEG structure (not just header bytes)', () => {
    it('accepts a structurally complete baseline SOF0', () => {
      const validated = validateAsset('logo', 'image/jpeg', makeJpeg({ prefix: JFIF_PREFIX }));
      expect(validated).toMatchObject({ width: 1, height: 1, contentType: 'image/jpeg' });
      expect(validateAsset('logo', 'image/jpeg', makeJpeg({ marker: 0xc2 }))).toMatchObject({
        width: 1
      });
    });

    // The reviewer's forged 11-byte probe: SOF length lies about its own body.
    rejectsInvalid(
      'logo',
      'image/jpeg',
      Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x02, 0x08, 0x00, 0x01, 0x00, 0x01]),
      'the forged 11-byte SOF probe'
    );
    rejectsInvalid(
      'logo',
      'image/jpeg',
      makeJpeg({ lengthOverride: 0xffff }),
      'a SOF with length 0xffff'
    );
    rejectsInvalid(
      'logo',
      'image/jpeg',
      makeJpeg({ truncate: 10 }),
      'a SOF cut inside the fixed header'
    );
    rejectsInvalid(
      'logo',
      'image/jpeg',
      makeJpeg({ truncate: makeJpeg().byteLength - 1 }),
      'a SOF truncated one byte short of the component table'
    );
    rejectsInvalid('logo', 'image/jpeg', makeJpeg({ precision: 12 }), '12-bit precision');
    rejectsInvalid('logo', 'image/jpeg', makeJpeg({ components: 2 }), 'a 2-component frame');
    rejectsInvalid('logo', 'image/jpeg', makeJpeg({ components: 5 }), 'a 5-component frame');
    rejectsInvalid('logo', 'image/jpeg', makeJpeg({ marker: 0xc3 }), 'lossless SOF3');
    rejectsInvalid('logo', 'image/jpeg', makeJpeg({ marker: 0xc9 }), 'arithmetic SOF9');
    rejectsInvalid(
      'logo',
      'image/jpeg',
      Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]),
      'SOS before any frame'
    );
    rejectsInvalid(
      'logo',
      'image/jpeg',
      Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]),
      'EOI before any frame'
    );
    rejectsInvalid(
      'logo',
      'image/jpeg',
      Uint8Array.from([
        0xff, 0xd8, 0xff, 0x10, 0x00, 0x02, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01,
        0x01, 0x11, 0x11, 0x11
      ]),
      'an unknown marker before the frame'
    );
    rejectsInvalid(
      'logo',
      'image/jpeg',
      Uint8Array.from([0xff, 0xd8, 0x00]),
      'a stuffed byte instead of a marker'
    );
    rejectsInvalid('logo', 'image/jpeg', Uint8Array.from([0xff, 0xd8]), 'SOI only');
  });

  describe('WebP structure', () => {
    it('accepts minimal lossless, extended and lossy files with true sizes', () => {
      expect(validateAsset('logo', 'image/webp', makeVp8l(7, 5))).toMatchObject({
        width: 7,
        height: 5
      });
      expect(validateAsset('logo', 'image/webp', makeVp8x(640, 480))).toMatchObject({
        width: 640,
        height: 480
      });
      expect(validateAsset('logo', 'image/webp', makeVp8(320, 240))).toMatchObject({
        width: 320,
        height: 240
      });
    });
    rejectsInvalid(
      'logo',
      'image/webp',
      riff('VP8L', 5, [0x2f, 0, 0, 0, 0], 1 << 20),
      'a RIFF size larger than the file'
    );
    rejectsInvalid(
      'logo',
      'image/webp',
      makeVp8x(640, 480, 9),
      'a VP8X chunk shorter than its canvas fields'
    );
    rejectsInvalid(
      'logo',
      'image/webp',
      riff('VP8 ', 10, [0x30, 0x01, 0x00, 0x00, 0x01, 0x2a, ...le16(320), ...le16(240)]),
      'a VP8 frame with a wrong start code'
    );
    rejectsInvalid(
      'logo',
      'image/webp',
      makeVp8l().slice(0, 24),
      'a VP8L truncated inside its size bits'
    );
  });

  describe('ICO (favicon slot only)', () => {
    it('accepts a one-entry icon with declared image/x-icon', () => {
      const validated = validateAsset('favicon', 'image/x-icon', makeIco(32, 32));
      expect(validated).toMatchObject({ contentType: 'image/x-icon', width: 32, height: 32 });
      // Directory 0 means a 256-pixel edge.
      expect(validateAsset('favicon', 'image/x-icon', makeIco(0, 0))).toMatchObject({
        width: 256,
        height: 256
      });
    });
    rejectsInvalid('logo', 'image/x-icon', makeIco(32, 32), 'an ICO outside the favicon slot');
    rejectsInvalid('favicon', 'image/png', makeIco(32, 32), 'an ICO declared as PNG');
    rejectsInvalid(
      'favicon',
      'image/x-icon',
      Uint8Array.from([0, 0, 1, 0, 0, 0]),
      'an ICO with zero entries'
    );
    rejectsInvalid(
      'favicon',
      'image/x-icon',
      makeIco(32, 32, { offsetOverride: 100 }),
      'an ICO payload outside the file'
    );
  });

  it('detects canonical content types by magic bytes', () => {
    expect(canonicalAssetContentType(REAL_PNG)).toBe('image/png');
    expect(canonicalAssetContentType(makeJpeg())).toBe('image/jpeg');
    expect(canonicalAssetContentType(makeVp8l())).toBe('image/webp');
    expect(canonicalAssetContentType(makeIco(16, 16))).toBe('image/x-icon');
    expect(() => canonicalAssetContentType(Uint8Array.from([1, 2, 3, 4]))).toThrowError(
      BrandingError
    );
  });
});

interface Fixture {
  store: InMemoryBrandingStore;
  transactor: MemoryBrandingTransactor;
  audit: InMemoryBrandingAuditLog;
  hostResolver: StaticBrandingHostResolver;
  deps: (over?: Partial<BrandingServiceDeps>) => BrandingServiceDeps;
}

function makeFixture(): Fixture {
  const store = new InMemoryBrandingStore(
    [
      { hostId: 'host-a' },
      { hostId: 'host-b', overrides: { companyName: 'B Corp', productName: 'B Product' } }
    ],
    () => FIXED_NOW
  );
  const transactor = new MemoryBrandingTransactor();
  const audit = new InMemoryBrandingAuditLog();
  const hostResolver = new StaticBrandingHostResolver('host-a', { 'b.example.com': 'host-b' });
  const deps = (over: Partial<BrandingServiceDeps> = {}): BrandingServiceDeps => ({
    store,
    transactor,
    audit,
    hostResolver,
    permission: allowPort,
    now: () => FIXED_NOW,
    ...over
  });
  return { store, transactor, audit, hostResolver, deps };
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

describe('authorization failure modes', () => {
  it('answers 401 for anonymous manage calls', async () => {
    const { deps } = makeFixture();
    const service = new BrandingService(deps());
    const anonymous = { ...ACTOR, userId: '', tenantId: '' };
    await expect(service.manageProfile('', anonymous)).rejects.toMatchObject({
      kind: 'unauthenticated',
      code: 'authentication_required'
    });
  });

  it('answers 403 branding_forbidden when the port denies', async () => {
    const service = new BrandingService(makeFixture().deps({ permission: denyPort }));
    await expect(service.updateProfile('', ACTOR, profileCommand())).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'branding_forbidden'
    });
  });

  it('answers 503 when the permission port throws (dependency failure, never allow)', async () => {
    const service = new BrandingService(makeFixture().deps({ permission: brokenPort }));
    await expect(
      service.uploadAsset('', ACTOR, {
        slot: 'logo',
        declaredContentType: 'image/png',
        content: REAL_PNG
      })
    ).rejects.toMatchObject({
      kind: 'unavailable',
      code: 'branding_unavailable'
    });
  });

  it('answers 503 when no permission port is wired', async () => {
    const service = new BrandingService(makeFixture().deps({ permission: null }));
    await expect(service.resetAsset('', ACTOR, 'logo')).rejects.toMatchObject({
      kind: 'unavailable',
      code: 'branding_unavailable'
    });
  });
});

describe('dependency-honest writes', () => {
  it('refuses updateProfile without a transactor and leaves state untouched', async () => {
    const { store, audit, deps } = makeFixture();
    const service = new BrandingService(deps({ transactor: null }));
    await expect(service.updateProfile('host-a', ACTOR, profileCommand())).rejects.toMatchObject({
      kind: 'unavailable'
    });
    expect((await store.getProfile('host-a')).companyName).toBe(
      defaultProfile(FIXED_NOW).companyName
    );
    expect(audit.entries).toHaveLength(0);
  });

  it('refuses mutations without an audit writer and leaves state untouched', async () => {
    const { store, audit, deps } = makeFixture();
    const service = new BrandingService(deps({ audit: null }));
    await expect(
      service.uploadAsset('host-a', ACTOR, {
        slot: 'logo',
        declaredContentType: 'image/png',
        content: REAL_PNG
      })
    ).rejects.toMatchObject({ kind: 'unavailable' });
    await expect(service.updateProfile('host-a', ACTOR, profileCommand())).rejects.toMatchObject({
      kind: 'unavailable'
    });
    await expect(service.resetAsset('host-a', ACTOR, 'logo')).rejects.toMatchObject({
      kind: 'unavailable'
    });
    expect(audit.entries).toHaveLength(0);
    await expect(store.getAsset('host-a', 'logo')).rejects.toMatchObject({ kind: 'not_found' });
  });

  it('keeps the anonymous public read as documented degradation', async () => {
    const service = new BrandingService({
      store: null,
      hostResolver: null,
      audit: null,
      transactor: null,
      permission: null,
      now: () => FIXED_NOW
    });
    const result = await service.publicProfile('a.example.com');
    expect(result.fallback).toBe(true);
    expect(result.profile.companyName).toBe(defaultProfile(FIXED_NOW).companyName);
  });
});

describe('memory transaction boundary', () => {
  class FailingAudit implements BrandingAuditWriter {
    constructor(private readonly observe?: () => Promise<void> | void) {}
    async record(): Promise<void> {
      await this.observe?.();
      throw new Error('audit write failed');
    }
  }

  it('rolls back a profile update when the audit record fails', async () => {
    const { store, deps } = makeFixture();
    const service = new BrandingService(deps({ audit: new FailingAudit() }));
    await expect(service.updateProfile('host-a', ACTOR, profileCommand())).rejects.toThrow(
      'audit write failed'
    );
    const after = await store.getProfile('host-a');
    expect(after.companyName).toBe(defaultProfile(FIXED_NOW).companyName);
    expect(after.revision).toBe(1);
  });

  it('readers see pre-transaction state until commit', async () => {
    const { store, deps } = makeFixture();
    let seenDuringRecord: string | undefined;
    const service = new BrandingService(
      deps({
        audit: new FailingAudit(async () => {
          seenDuringRecord = (await store.getProfile('host-a')).companyName;
        })
      })
    );
    await expect(service.updateProfile('host-a', ACTOR, profileCommand())).rejects.toThrow(
      'audit write failed'
    );
    expect(seenDuringRecord).toBe(defaultProfile(FIXED_NOW).companyName);
  });

  it('keeps the previous asset bytes when a replace fails at audit time', async () => {
    const { store, audit, deps } = makeFixture();
    const good = new BrandingService(deps());
    const first = await good.uploadAsset('host-a', ACTOR, {
      slot: 'logo',
      declaredContentType: 'image/png',
      content: REAL_PNG
    });
    expect(first.revision).toBe(1);

    const replacement = makePng(2, 2);
    const failing = new BrandingService(deps({ audit: new FailingAudit() }));
    await expect(
      failing.uploadAsset('host-a', ACTOR, {
        slot: 'logo',
        declaredContentType: 'image/png',
        content: replacement
      })
    ).rejects.toThrow('audit write failed');

    const survivor = await store.getAsset('host-a', 'logo');
    expect(survivor.revision).toBe(1);
    expect([...survivor.content]).toEqual([...REAL_PNG]);
    expect(audit.entries).toHaveLength(1); // only the successful upload
  });

  it('rolls back an asset delete when the audit record fails', async () => {
    const { store, deps } = makeFixture();
    const good = new BrandingService(deps());
    await good.uploadAsset('host-a', ACTOR, {
      slot: 'favicon',
      declaredContentType: 'image/png',
      content: REAL_PNG
    });
    const failing = new BrandingService(deps({ audit: new FailingAudit() }));
    await expect(failing.resetAsset('host-a', ACTOR, 'favicon')).rejects.toThrow(
      'audit write failed'
    );
    await expect(store.getAsset('host-a', 'favicon')).resolves.toMatchObject({ revision: 1 });
  });

  it('commits mutation and audit together on success', async () => {
    const { store, audit, deps } = makeFixture();
    const service = new BrandingService(deps());
    const updated = await service.updateProfile('host-a', ACTOR, profileCommand());
    expect(updated.revision).toBe(2);
    expect((await store.getProfile('host-a')).companyName).toBe('Acme');
    expect(audit.entries).toHaveLength(1);
    expect(audit.entries[0]).toMatchObject({
      action: 'branding.profile.update',
      actorUserId: ACTOR.userId,
      tenantId: ACTOR.tenantId
    });
  });

  it('rejects foreign transaction handles instead of half-applying', async () => {
    const store = new InMemoryBrandingStore([{ hostId: 'host-a' }], () => FIXED_NOW);
    await expect(
      store.updateProfile('host-a', profileCommand(), ACTOR.userId, {
        brandingTx: 'branding-tx'
      } as never)
    ).rejects.toThrow('外部事务句柄');
  });
});

describe('host attribution', () => {
  it('resolves profiles by hostname and falls back to the default host', async () => {
    const { deps } = makeFixture();
    const service = new BrandingService(deps());
    expect((await service.publicProfile('b.example.com')).profile.companyName).toBe('B Corp');
    expect((await service.publicProfile('unknown.example.com')).profile.companyName).not.toBe(
      'B Corp'
    );
    expect((await service.publicProfile('')).fallback).toBe(false);
  });

  it('serves public assets only from the resolved host, slots scoped', async () => {
    const { deps } = makeFixture();
    const service = new BrandingService(deps());
    await service.uploadAsset('host-b', ACTOR, {
      slot: 'logo',
      declaredContentType: 'image/png',
      content: REAL_PNG
    });
    await expect(service.publicAsset('b.example.com', 'logo')).resolves.toMatchObject({
      byteSize: REAL_PNG.byteLength
    });
    await expect(service.publicAsset('a.example.com', 'logo')).rejects.toMatchObject({
      kind: 'not_found'
    });
    await expect(service.publicAsset('b.example.com', 'favicon')).rejects.toMatchObject({
      kind: 'not_found'
    });
  });

  it('falls back to the default profile when persistence fails', async () => {
    const explodingResolver: BrandingHostResolver = {
      resolveHost: async () => {
        throw new Error('login-host store unreachable');
      }
    };
    const service = new BrandingService(makeFixture().deps({ hostResolver: explodingResolver }));
    const result = await service.publicProfile('a.example.com');
    expect(result.fallback).toBe(true);
    expect(result.profile.companyName).toBe(defaultProfile(FIXED_NOW).companyName);
  });

  it('answers explicit hostId on the manage surface and the default host for empty', async () => {
    const { deps } = makeFixture();
    const service = new BrandingService(deps());
    expect((await service.manageProfile('host-b', ACTOR)).companyName).toBe('B Corp');
    expect((await service.manageProfile('', ACTOR)).companyName).toBe(
      defaultProfile(FIXED_NOW).companyName
    );
  });

  it('refuses assets for hosts the login-host authority does not know', async () => {
    const { store, deps } = makeFixture();
    const service = new BrandingService(deps());
    await expect(
      service.uploadAsset('host-unknown', ACTOR, {
        slot: 'logo',
        declaredContentType: 'image/png',
        content: REAL_PNG
      })
    ).rejects.toMatchObject({ kind: 'conflict' });
    expect((await store.getProfile('host-a')).assets).toEqual({});
  });
});

describe('official Cordis plugin lifecycle', () => {
  async function mountedPlugin(deps: BrandingServiceDeps): Promise<{ ctx: Context; fiber: Fiber }> {
    const ctx = new Context();
    const fiber = ctx.plugin(createBrandingPlugin(deps), {
      uploadRateLimit: 5,
      uploadRateWindowMs: 60_000
    });
    await fiber;
    return { ctx, fiber };
  }

  it('exposes the service on the context and serves work', async () => {
    const { deps } = makeFixture();
    const { ctx, fiber } = await mountedPlugin(deps());
    try {
      const profile = await ctx.branding.branding.manageProfile('host-b', ACTOR);
      expect(profile.companyName).toBe('B Corp');
    } finally {
      await fiber.dispose();
    }
  });

  it('dispose waits for in-flight calls: gate closes at once, disposal drains', async () => {
    const { store, deps } = makeFixture();
    let releaseAudit: (() => void) | undefined;
    const gatedAudit: BrandingAuditWriter = {
      record: async () => {
        await new Promise<void>((resolve) => {
          releaseAudit = resolve;
        });
      }
    };
    const { ctx, fiber } = await mountedPlugin(deps({ audit: gatedAudit }));
    const service = ctx.branding.branding;
    const inFlight = service.updateProfile('host-a', ACTOR, profileCommand());
    // Let the chain reach the gated audit record before disposing.
    await new Promise((resolve) => setImmediate(resolve));
    expect(releaseAudit).toBeDefined();

    const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    const disposing = fiber.dispose();
    // The gate closes during disposal…
    for (let turn = 0; turn < 20 && !service.closed; turn += 1) await tick();
    expect(service.closed).toBe(true);
    // …but disposal itself must NOT settle while an admitted write is still
    // in flight — this is exactly what a pool owner closing underneath the
    // plugin would race against.
    let settled = false;
    void disposing.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    for (let turn = 0; turn < 5; turn += 1) await tick();
    expect(settled).toBe(false);

    releaseAudit!();
    await disposing;
    // The admitted call converged and committed, audit and all.
    await expect(inFlight).resolves.toMatchObject({ revision: 2 });
    expect((await store.getProfile('host-a')).companyName).toBe('Acme');
    // New calls reject.
    await expect(service.manageProfile('host-a', ACTOR)).rejects.toMatchObject({
      kind: 'unavailable',
      code: 'branding_unavailable'
    });
  });
});

describe('profile normalization', () => {
  it('trims, uppercases the theme color and drops blank story lines', () => {
    const clean = normalizeAndValidateProfile(
      profileCommand({ themeColor: ' #7c3aed ', loginStoryLines: ['  ', 'Real line', ''] })
    );
    expect(clean.themeColor).toBe('#7C3AED');
    expect(clean.loginStoryLines).toEqual(['Real line']);
  });

  for (const [name, command] of [
    ['empty companyName', profileCommand({ companyName: ' ' })],
    ['unknown locale', profileCommand({ defaultLocale: 'xx-XX' })],
    ['non-hex theme color', profileCommand({ themeColor: 'purple' })],
    [
      'too many story lines',
      profileCommand({ loginStoryLines: Array.from({ length: 13 }, (_, i) => `L${i}`) })
    ],
    ['invalid support email', profileCommand({ supportEmail: 'not-an-email' })],
    ['non-http URL', profileCommand({ supportUrl: 'ftp://acme.example.com' })],
    ['URL with credentials', profileCommand({ privacyUrl: 'https://user:pass@acme.example.com' })],
    ['overlong field', profileCommand({ companyName: 'x'.repeat(121) })]
  ] as [string, UpdateProfileCommand][]) {
    it(`rejects ${name}`, () => {
      expect(() => normalizeAndValidateProfile(command)).toThrowError(BrandingError);
    });
  }
});

describe('hostname normalization', () => {
  it('takes the first forwarded entry, strips ports and lowercases', () => {
    expect(normalizeHostname('B.Example.com:443')).toBe('b.example.com');
    expect(normalizeHostname('b.example.com, c.example.com')).toBe('b.example.com');
    expect(normalizeHostname('  [::1]:8443 ')).toBe('[::1]');
    expect(normalizeHostname('')).toBe('');
  });
});

describe('slot surface', () => {
  it('enumerates exactly the five legacy slots', () => {
    expect([...ASSET_SLOTS]).toEqual([
      'logo',
      'logo_dark',
      'logo_mark',
      'favicon',
      'login_background'
    ]);
  });
});
