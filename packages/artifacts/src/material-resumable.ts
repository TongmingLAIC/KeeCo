import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { newEntityId, isEntityId } from '@keeco/ids';
import type { SqliteDatabase } from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import {
  MaterialError,
  type MaterialDescriptor,
  type MaterialReceipt,
  type MaterialTransfer
} from './material.js';

export const MATERIAL_CHUNK_BYTES = 256 * 1024;
export const MATERIAL_MAX_BYTES = 32 * 1024 * 1024;
const digest = (bytes: Uint8Array) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
export interface MaterialManifest {
  sourceDeviceId: string;
  resourceId: string;
  path: string;
  version: number;
  name: string;
  mediaType: string;
  sizeBytes: number;
  digest: string;
  chunkBytes: number;
  chunks: { index: number; sizeBytes: number; digest: string }[];
}
export type MaterialTransferState =
  'prepared' | 'transferring' | 'paused' | 'verified' | 'committing' | 'committed' | 'aborted';
export interface ResumableMaterialRecord {
  id: string;
  ownerId: string;
  pairingId: string;
  grantId: string;
  sourceId: string | null;
  direction: 'incoming' | 'outgoing';
  requestKey: string;
  state: MaterialTransferState;
  manifest: MaterialManifest;
  descriptor: MaterialDescriptor;
  expiresAt: string;
  confirmed: number[];
  receipt: MaterialReceipt | null;
  error: string | null;
}
function fail(
  code:
    | 'material_conflict'
    | 'material_invalid'
    | 'material_not_permitted'
    | 'material_digest_mismatch'
    | 'material_too_large',
  message: string,
  status = 409
): never {
  throw new MaterialError(code, status, message);
}

/** Original material owner: durable staging only; publication stays in MaterialTransfer/ArtifactService. */
export class ResumableMaterialTransfer {
  constructor(
    readonly db: SqliteDatabase,
    private readonly directory: string,
    private readonly materials: MaterialTransfer,
    private readonly options: { now?: () => Date; availableBytes?: () => Promise<number> } = {}
  ) {}
  private now() {
    return (this.options.now?.() ?? new Date()).toISOString();
  }
  async initialize() {
    await this.db.coordinate('material-resumable:initialize', async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const version = Number(
        (
          await this.db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
            'material-resumable'
          ])
        ).rows[0]?.version ?? 0
      );
      if (version <= 1) {
        await applyDomainMigrations(this.db, 'material-resumable', [
          {
            version: 1,
            statements: [
              {
                script: true,
                sql: `
      CREATE TABLE material_transfers(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,pairing_id TEXT NOT NULL,direction TEXT NOT NULL,
        request_key TEXT NOT NULL,state TEXT NOT NULL,record TEXT NOT NULL,expires_at TEXT NOT NULL,created_at TEXT NOT NULL,
        UNIQUE(account_id,pairing_id,direction,request_key));
      CREATE TABLE material_transfer_chunks(transfer_id TEXT NOT NULL REFERENCES material_transfers(id),position INTEGER NOT NULL,
        digest TEXT NOT NULL,size_bytes INTEGER NOT NULL,PRIMARY KEY(transfer_id,position));
    `
              }
            ]
          }
        ]);
      }
      await migrateLocalOwnerTables(this.db, 'material_transfers', [
        { table: 'material_transfers', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
      ]);
      await this.db.migrate('material-transfer-owner-record', 1, [
        {
          sql: "UPDATE material_transfers SET record=json_remove(json_set(record,'$.ownerId',owner_id),'$.accountId')"
        }
      ]);
      // The owner cutover records existing indexes in its immutable v1 receipt.
      await this.db.migrate('material-resumable', 2, [
        {
          sql: "CREATE INDEX IF NOT EXISTS material_transfers_active_expires_idx ON material_transfers(expires_at, id) WHERE state NOT IN ('committed','aborted')"
        }
      ]);
      // Interrupted I/O has no live owner after a process restart. Confirmed blocks remain authoritative.
      await this.db.query(
        "UPDATE material_transfers SET state='paused' WHERE state='transferring'"
      );
      await this.sweep();
    });
  }
  static manifest(
    input: Omit<MaterialManifest, 'sizeBytes' | 'digest' | 'chunkBytes' | 'chunks'>,
    bytes: Uint8Array
  ): MaterialManifest {
    const chunks: MaterialManifest['chunks'] = [];
    for (let at = 0; at < bytes.length; at += MATERIAL_CHUNK_BYTES) {
      const chunk = bytes.subarray(at, at + MATERIAL_CHUNK_BYTES);
      chunks.push({ index: chunks.length, sizeBytes: chunk.length, digest: digest(chunk) });
    }
    return {
      ...input,
      sizeBytes: bytes.length,
      digest: digest(bytes),
      chunkBytes: MATERIAL_CHUNK_BYTES,
      chunks
    };
  }
  private validate(m: MaterialManifest) {
    if (
      !isEntityId(m.sourceDeviceId) ||
      !isEntityId(m.resourceId) ||
      !Number.isInteger(m.version) ||
      m.version < 1 ||
      !m.name ||
      m.name.length > 500 ||
      !m.mediaType ||
      m.mediaType.length > 200 ||
      !m.path ||
      m.path.length > 1000 ||
      !/^sha256:[a-f0-9]{64}$/.test(m.digest) ||
      !Number.isSafeInteger(m.sizeBytes) ||
      m.sizeBytes < 0 ||
      m.sizeBytes > MATERIAL_MAX_BYTES ||
      m.chunkBytes !== MATERIAL_CHUNK_BYTES ||
      m.chunks.length !== Math.ceil(m.sizeBytes / MATERIAL_CHUNK_BYTES) ||
      m.chunks.some(
        (c, i) =>
          c.index !== i ||
          c.sizeBytes !== Math.min(MATERIAL_CHUNK_BYTES, m.sizeBytes - i * MATERIAL_CHUNK_BYTES) ||
          !/^sha256:[a-f0-9]{64}$/.test(c.digest)
      )
    )
      fail('material_invalid', '材料清单无效', 400);
  }
  async find(ownerId: string, pairingId: string, direction: string, requestKey: string) {
    const row = (
      await this.db.query(
        'SELECT id FROM material_transfers WHERE owner_id=? AND pairing_id=? AND direction=? AND request_key=?',
        [ownerId, pairingId, direction, requestKey]
      )
    ).rows[0];
    return row ? this.status(ownerId, String(row.id)) : null;
  }
  async prepare(
    input: Omit<ResumableMaterialRecord, 'id' | 'state' | 'confirmed' | 'receipt' | 'error'>
  ): Promise<ResumableMaterialRecord> {
    this.validate(input.manifest);
    if (
      input.descriptor.name !== input.manifest.name ||
      input.descriptor.digest !== input.manifest.digest ||
      input.descriptor.mediaType !== input.manifest.mediaType
    )
      fail('material_invalid', '材料描述与清单不一致', 400);
    await this.sweep();
    const nowMs = Date.parse(this.now());
    const expiresAtMs = Date.parse(input.expiresAt);
    if (
      !isEntityId(input.ownerId) ||
      !isEntityId(input.pairingId) ||
      !isEntityId(input.grantId) ||
      !input.requestKey ||
      input.requestKey.length > 256 ||
      !Number.isFinite(expiresAtMs) ||
      expiresAtMs <= nowMs ||
      expiresAtMs > nowMs + 86400_000
    )
      fail('material_invalid', '传输参数无效', 400);
    const normalizedExpiresAt = new Date(expiresAtMs).toISOString();
    return this.db.coordinate('material-reservations', async () => {
      const prior = await this.find(
        input.ownerId,
        input.pairingId,
        input.direction,
        input.requestKey
      );
      if (prior) {
        for (const key of ['manifest', 'descriptor', 'grantId', 'sourceId'] as const)
          if (JSON.stringify(prior[key]) !== JSON.stringify(input[key]))
            fail('material_conflict', '同一传输请求内容已变化');
        return prior;
      }
      const rows = (
        await this.db.query(
          "SELECT record FROM material_transfers WHERE state NOT IN ('aborted','committed')",
          []
        )
      ).rows;
      const reserved = rows.reduce(
        (n, r) => n + (JSON.parse(String(r.record)) as ResumableMaterialRecord).manifest.sizeBytes,
        0
      );
      const free = this.options.availableBytes
        ? await this.options.availableBytes()
        : await statfs(this.directory).then((s) => s.bavail * s.bsize);
      if (
        rows.length >= 16 ||
        reserved + input.manifest.sizeBytes > 256 * 1024 * 1024 ||
        free < 2 * input.manifest.sizeBytes + reserved + 16 * 1024 * 1024
      )
        fail('material_too_large', '传输空间不足，请清理未完成传输', 507);
      const record: ResumableMaterialRecord = {
        ...input,
        expiresAt: normalizedExpiresAt,
        id: newEntityId(),
        state: 'prepared',
        confirmed: [],
        receipt: null,
        error: null
      };
      await mkdir(join(this.directory, record.id), { mode: 0o700 });
      try {
        await this.db.query(
          'INSERT INTO material_transfers(id,owner_id,pairing_id,direction,request_key,state,record,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
          [
            record.id,
            record.ownerId,
            record.pairingId,
            record.direction,
            record.requestKey,
            record.state,
            JSON.stringify(record),
            record.expiresAt,
            this.now()
          ]
        );
      } catch (error) {
        await rm(join(this.directory, record.id), { recursive: true, force: true });
        throw error;
      }
      return record;
    });
  }
  async status(ownerId: string, id: string): Promise<ResumableMaterialRecord> {
    if (!isEntityId(id)) fail('material_invalid', '传输标识无效', 400);
    const row = (
      await this.db.query('SELECT record,state FROM material_transfers WHERE id=? AND owner_id=?', [
        id,
        ownerId
      ])
    ).rows[0];
    if (!row) fail('material_not_permitted', '传输不可访问', 403);
    const record = JSON.parse(String(row!.record)) as ResumableMaterialRecord;
    record.state = String(row!.state) as MaterialTransferState;
    record.confirmed = (
      await this.db.query(
        'SELECT position FROM material_transfer_chunks WHERE transfer_id=? ORDER BY position',
        [id]
      )
    ).rows.map((r) => Number(r.position));
    return record;
  }
  async list(ownerId: string) {
    const rows = (
      await this.db.query(
        "SELECT id FROM material_transfers WHERE owner_id=? AND direction='incoming' ORDER BY created_at DESC LIMIT 100",
        [ownerId]
      )
    ).rows;
    return Promise.all(rows.map((r) => this.status(ownerId, String(r.id))));
  }
  private active(r: ResumableMaterialRecord) {
    const expiresAtMs = Date.parse(r.expiresAt);
    if (
      r.state === 'aborted' ||
      !Number.isFinite(expiresAtMs) ||
      expiresAtMs <= Date.parse(this.now())
    )
      fail('material_not_permitted', '传输已取消或过期', 403);
  }
  private async save(record: ResumableMaterialRecord) {
    await this.db.query('UPDATE material_transfers SET state=?,record=? WHERE id=?', [
      record.state,
      JSON.stringify({ ...record, confirmed: [] }),
      record.id
    ]);
  }
  async putChunk(ownerId: string, id: string, index: number, bytes: Uint8Array) {
    return this.db.coordinate(`material-transfer:${id}`, async () => {
      const record = await this.status(ownerId, id);
      this.active(record);
      if (!['prepared', 'transferring', 'paused', 'verified'].includes(record.state))
        fail('material_conflict', '传输状态不允许写入');
      const chunk = record.manifest.chunks[index];
      if (!chunk || bytes.length !== chunk.sizeBytes || digest(bytes) !== chunk.digest)
        fail('material_digest_mismatch', '分块校验失败');
      const path = join(this.directory, id, String(index));
      if (record.confirmed.includes(index)) {
        if (digest(await readFile(path)) !== chunk.digest)
          fail('material_digest_mismatch', '已确认分块损坏');
        return record;
      }
      const file = await open(path + '.part', 'w', 0o600);
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(path + '.part', path);
      if (process.platform !== 'win32') {
        const dir = await open(join(this.directory, id), 'r');
        try {
          await dir.sync();
        } finally {
          await dir.close();
        }
      }
      await this.db.query(
        'INSERT INTO material_transfer_chunks(transfer_id,position,digest,size_bytes) VALUES(?,?,?,?)',
        [id, index, chunk.digest, chunk.sizeBytes]
      );
      return this.status(ownerId, id);
    });
  }
  async readChunk(ownerId: string, id: string, index: number) {
    const r = await this.status(ownerId, id);
    this.active(r);
    const chunk = r.manifest.chunks[index];
    if (!chunk || !r.confirmed.includes(index)) fail('material_invalid', '分块尚未就绪', 409);
    const bytes = await readFile(join(this.directory, id, String(index)));
    if (bytes.length !== chunk.sizeBytes || digest(bytes) !== chunk.digest)
      fail('material_digest_mismatch', '分块校验失败');
    return bytes;
  }
  private async *content(record: ResumableMaterialRecord, guard: () => Promise<void>) {
    for (const chunk of record.manifest.chunks) {
      await guard();
      yield await this.readChunk(record.ownerId, record.id, chunk.index);
    }
    await guard();
  }
  async verify(ownerId: string, id: string) {
    return this.db.coordinate(`material-transfer:${id}`, async () => {
      const r = await this.status(ownerId, id);
      this.active(r);
      if (r.state === 'committed') return r;
      if (r.state === 'committing') fail('material_conflict', '材料正在提交');
      const hash = createHash('sha256');
      let size = 0;
      for await (const chunk of this.content(r, async () => {})) {
        hash.update(chunk);
        size += chunk.length;
      }
      if (size !== r.manifest.sizeBytes || 'sha256:' + hash.digest('hex') !== r.manifest.digest)
        fail('material_digest_mismatch', '材料校验失败');
      r.state = 'verified';
      r.error = null;
      await this.save(r);
      return r;
    });
  }
  async commit(ownerId: string, id: string, guard: () => Promise<void>) {
    return this.db.coordinate(`material-transfer:${id}`, async () => {
      const r = await this.status(ownerId, id);
      await guard();
      if (r.state === 'committed') return r;
      this.active(r);
      if (r.direction !== 'incoming' || !['verified', 'committing'].includes(r.state))
        fail('material_conflict', '材料尚未完成校验');
      r.state = 'committing';
      await this.save(r);
      // Same owner/key recovers a publication whose response or transfer-state write was lost.
      r.receipt = await this.materials.submit({
        requestKey: r.id,
        descriptor: r.descriptor,
        content: this.content(r, guard),
        resumeInterrupted: true
      });
      if (r.receipt.status !== 'available') fail('material_conflict', '材料尚未提交');
      r.state = 'committed';
      r.error = null;
      await this.save(r);
      await rm(join(this.directory, id), { recursive: true, force: true });
      return r;
    });
  }
  async setState(
    ownerId: string,
    id: string,
    state: 'transferring' | 'paused',
    error: string | null = null
  ) {
    return this.db.coordinate(`material-transfer:${id}`, async () => {
      const r = await this.status(ownerId, id);
      this.active(r);
      if (['committed', 'aborted', 'committing'].includes(r.state)) return r;
      r.state = state;
      r.error = error;
      await this.save(r);
      return r;
    });
  }
  async abort(ownerId: string, id: string) {
    return this.db.coordinate(`material-transfer:${id}`, async () => {
      const r = await this.status(ownerId, id);
      if (r.state === 'committed' || r.state === 'committing')
        fail('material_conflict', '已提交或正在提交的材料不可取消');
      r.state = 'aborted';
      r.error = null;
      await this.save(r);
      await rm(join(this.directory, id), { recursive: true, force: true });
      return r;
    });
  }
  async sweep() {
    const rows = (
      await this.db.query(
        "SELECT id,owner_id FROM material_transfers WHERE expires_at<=? AND state NOT IN ('committed','aborted')",
        [this.now()]
      )
    ).rows;
    for (const row of rows)
      await this.db.coordinate(`material-transfer:${row.id}`, async () => {
        const r = await this.status(String(row.owner_id), String(row.id));
        if (r.state === 'committed') return;
        if (r.state === 'committing') {
          const receipt = await this.materials.retireIncomplete(r.descriptor.tenantId, r.id);
          if (receipt?.status === 'available') {
            r.receipt = receipt;
            r.state = 'committed';
          } else r.state = 'aborted';
        } else r.state = 'aborted';
        r.error = null;
        await this.save(r);
        await rm(join(this.directory, r.id), { recursive: true, force: true });
      });
    const completed = (
      await this.db.query(
        "SELECT id FROM material_transfers WHERE state IN ('committed','aborted')"
      )
    ).rows;
    for (const row of completed)
      await rm(join(this.directory, String(row.id)), { recursive: true, force: true });
  }
}
