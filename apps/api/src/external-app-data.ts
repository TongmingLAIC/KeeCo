import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { credentialKey, type CredentialStore, type CredentialReader } from '@keeco/credentials';

const bindingSchema = z.strictObject({
  installationId: z.uuidv7(),
  tenantId: z.string().min(1).max(200),
  owner: z.strictObject({ kind: z.enum(['local-owner', 'account', 'enterprise']), id: z.uuidv7() }),
  providerAppId: z.uuidv7(),
  externalAccountId: z.uuidv7()
});
export type ExternalAppDataBinding = z.infer<typeof bindingSchema>;
export type ExternalAppDataAction =
  'provision' | 'read' | 'write' | 'destroy' | 'clear-private' | 'rotate';

export interface ExternalAppDataPosition {
  partition: string;
  resourceHash: string;
}
export interface ExternalAppDataRow extends ExternalAppDataPosition {
  sealed: string;
}
export const EXTERNAL_APP_DATA_PAGE_SIZE = 16;
const wellFormedResource = (value: string): boolean =>
  Buffer.from(value, 'utf8').toString('utf8') === value;
export function externalAppResourceHash(value: string): string {
  if (!wellFormedResource(value)) throw new Error('external_app_data_resource_invalid');
  return createHash('sha256').update(value).digest('hex');
}

/** Ciphertext only. No installation, identity, permission or content authority
 * lives here. A call given a reader runs on that open transaction alone. */
export interface ExternalAppDataStorage {
  /** Optional maintenance port. Scan uses stable composite-key ordering. Replace
   * compares the exact observed ciphertext and fails rather than losing a write. */
  scan?(
    installationId: string,
    after: ExternalAppDataPosition | undefined,
    reader?: CredentialReader
  ): Promise<ExternalAppDataRow[]>;
  replace?(
    installationId: string,
    row: ExternalAppDataRow,
    sealed: string,
    reader?: CredentialReader
  ): Promise<void>;
  read(
    installationId: string,
    partition: string,
    resourceKey: string,
    reader?: CredentialReader
  ): Promise<string | null>;
  write(
    installationId: string,
    partition: string,
    resourceKey: string,
    sealed: string,
    reader?: CredentialReader
  ): Promise<void>;
  clear(installationId: string, partition?: string, reader?: CredentialReader): Promise<void>;
}

/** Bound by the trusted composition root to the current actor. Must verify the
 * exact installation/owner/provider-app/external-account mapping, current
 * lifecycle, domain permission and resource/partition scope on EVERY call.
 * Cleanup uses management authority after access has already been denied. */
export type ExternalAppDataAuthorize = (
  binding: ExternalAppDataBinding,
  action: ExternalAppDataAction,
  scope: { partition: string; resourceKey?: string },
  reader?: CredentialReader
) => Promise<void>;

/** Required final authority fence, effective through the actual commit. Given
 * a reader, it checks and holds authority through that reader alone: the open
 * transaction that commits the key record and the ciphertext together. */
export type ExternalAppDataCommitGuard = <T>(
  binding: ExternalAppDataBinding,
  action: 'provision' | 'destroy' | 'write' | 'clear-private' | 'rotate',
  scope: { partition: string; resourceKey?: string },
  reader: CredentialReader | undefined,
  task: () => Promise<T>
) => Promise<T>;

const keyString = z.string().regex(/^[A-Za-z0-9+/]{43}=$/);
const keyRecord = z.union([
  z.strictObject({
    version: z.literal(1),
    state: z.literal('active'),
    binding: bindingSchema,
    key: keyString
  }),
  z.strictObject({
    version: z.literal(2),
    state: z.literal('active'),
    binding: bindingSchema,
    key: keyString,
    rotation: z.strictObject({ previousKey: keyString }).optional()
  }),
  z.strictObject({ version: z.literal(1), state: z.literal('destroyed'), binding: bindingSchema })
]);
type KeyRecord = z.infer<typeof keyRecord>;
const envelopeFields = {
  nonce: z.string().length(16),
  tag: z.string().length(24),
  data: z.string()
};
const envelope = z.discriminatedUnion('version', [
  z.strictObject({ version: z.literal(1), ...envelopeFields }),
  z.strictObject({
    version: z.literal(2),
    keyId: z.string().regex(/^[a-f0-9]{64}$/),
    ...envelopeFields
  })
]);
const resourceSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine(wellFormedResource, 'external_app_data_resource_invalid');
const partitionSchema = z.union([z.literal(''), z.uuidv7()]);
const MAX_BYTES = 16 * 1024 * 1024;

function bindingIdentity(binding: ExternalAppDataBinding): string {
  return JSON.stringify([
    binding.installationId,
    binding.tenantId,
    binding.owner.kind,
    binding.owner.id,
    binding.providerAppId,
    binding.externalAccountId
  ]);
}

function recordOf(value: unknown, binding: ExternalAppDataBinding): KeyRecord {
  if (value === undefined) throw new Error('external_app_data_missing');
  const record = keyRecord.safeParse(value);
  if (!record.success) throw new Error('external_app_data_key_invalid');
  if (bindingIdentity(record.data.binding) !== bindingIdentity(binding))
    throw new Error('external_app_binding_mismatch');
  return record.data;
}

function materialOf(encoded: string): Buffer {
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    key.fill(0);
    throw new Error('external_app_data_key_invalid');
  }
  return key;
}
function keyOf(record: KeyRecord): Buffer {
  if (record.state !== 'active') throw new Error('external_app_data_revoked');
  return materialOf(record.key);
}
function fingerprint(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex');
}

function aad(
  binding: ExternalAppDataBinding,
  partition: string,
  resource: string,
  keyId?: string
): Buffer {
  return Buffer.from(
    JSON.stringify(
      keyId === undefined
        ? ['keeco-external-app-data-v1', bindingIdentity(binding), partition, resource]
        : ['keeco-external-app-data-v2', bindingIdentity(binding), partition, resource, keyId]
    )
  );
}

function seal(
  binding: ExternalAppDataBinding,
  partition: string,
  hash: string,
  key: Buffer,
  data: Uint8Array
): string {
  const nonce = randomBytes(12),
    keyId = fingerprint(key);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad(binding, partition, hash, keyId));
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  return JSON.stringify({
    version: 2,
    keyId,
    nonce: nonce.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: encrypted.toString('base64')
  });
}

function unseal(
  binding: ExternalAppDataBinding,
  partition: string,
  hash: string,
  sealed: string,
  record: KeyRecord,
  resourceKey?: string
): { bytes: Buffer; keyId?: string } {
  if (record.state !== 'active') throw new Error('external_app_data_revoked');
  let key: Buffer | undefined;
  let chunk: Buffer | undefined;
  try {
    if (sealed.length > MAX_BYTES * 2) throw new Error('oversized');
    const value = envelope.parse(JSON.parse(sealed));
    const prior = record.version === 2 ? record.rotation?.previousKey : undefined;
    if (value.version === 1) {
      if (resourceKey === undefined || externalAppResourceHash(resourceKey) !== hash)
        throw new Error('legacy_resource_required');
      key = materialOf(prior ?? record.key);
    } else {
      key = keyOf(record);
      if (fingerprint(key) !== value.keyId) {
        key.fill(0);
        if (!prior) throw new Error('unknown_key');
        key = materialOf(prior);
        if (fingerprint(key) !== value.keyId) throw new Error('unknown_key');
      }
    }
    const nonce = Buffer.from(value.nonce, 'base64'),
      tag = Buffer.from(value.tag, 'base64'),
      ciphertext = Buffer.from(value.data, 'base64');
    if (
      nonce.length !== 12 ||
      tag.length !== 16 ||
      ciphertext.length > MAX_BYTES ||
      nonce.toString('base64') !== value.nonce ||
      tag.toString('base64') !== value.tag ||
      ciphertext.toString('base64') !== value.data
    )
      throw new Error('invalid_envelope');
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(
      value.version === 1
        ? aad(binding, partition, resourceKey!)
        : aad(binding, partition, hash, value.keyId)
    );
    decipher.setAuthTag(tag);
    chunk = decipher.update(ciphertext);
    const bytes = Buffer.concat([chunk, decipher.final()]);
    return value.version === 1 ? { bytes } : { bytes, keyId: value.keyId };
  } catch (error) {
    if (error instanceof Error && error.message === 'legacy_resource_required')
      // eslint-disable-next-line preserve-caught-error -- Untrusted envelope errors can contain resource names or ciphertext; expose only the maintenance code.
      throw new Error('external_app_data_legacy_resource_required');
    // eslint-disable-next-line preserve-caught-error -- Do not propagate cryptographic/parser diagnostics or untrusted serialized input across this boundary.
    throw new Error('external_app_data_corrupt');
  } finally {
    key?.fill(0);
    chunk?.fill(0);
  }
}

/** Each installation gets independent random AES-256-GCM data material in the
 * credential authority, protected by its host key. Tokens never enter the data
 * store. A durable keyless tombstone prevents cleanup retries from provisioning
 * again. Credential backup retention is the host's responsibility: logical key
 * removal alone must NOT be advertised as erasure of retained backups. */
export class ExternalAppData {
  constructor(
    private readonly credentials: CredentialStore,
    private readonly storage: ExternalAppDataStorage,
    private readonly authorize: ExternalAppDataAuthorize,
    private readonly withCommit: ExternalAppDataCommitGuard
  ) {}

  async provision(input: ExternalAppDataBinding): Promise<void> {
    const binding = bindingSchema.parse(input);
    await this.mutateKey(binding, 'provision', async (current) => {
      if (current !== undefined) {
        const key = keyOf(recordOf(current, binding));
        key.fill(0);
        return undefined;
      }
      const key = randomBytes(32);
      try {
        return { version: 2, state: 'active', binding, key: key.toString('base64') };
      } finally {
        key.fill(0);
      }
    });
  }

  async write(
    input: ExternalAppDataBinding,
    partition: string,
    resourceKey: string,
    bytes: Uint8Array
  ): Promise<void> {
    const binding = bindingSchema.parse(input);
    this.validateScope(partition, resourceKey);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_BYTES)
      throw new Error('external_app_data_size_invalid');
    // Copy before the first await: a caller cannot mutate the buffer after its
    // resource/egress decision while a credential lock is pending.
    const data = Buffer.from(bytes);
    try {
      await this.credentials.transactRecord(
        binding.tenantId,
        this.address(binding),
        async (current, reader) => {
          await this.authorize(binding, 'write', { partition, resourceKey }, reader);
          const key = keyOf(recordOf(current, binding));
          try {
            const sealed = seal(
              binding,
              partition,
              externalAppResourceHash(resourceKey),
              key,
              data
            );
            await this.withCommit(
              binding,
              'write',
              { partition, resourceKey },
              reader,
              async () => {
                await this.authorize(binding, 'write', { partition, resourceKey }, reader);
                await this.storage.write(
                  binding.installationId,
                  partition,
                  resourceKey,
                  sealed,
                  reader
                );
                await this.authorize(binding, 'write', { partition, resourceKey }, reader);
              }
            );
          } finally {
            key.fill(0);
          }
          return undefined;
        }
      );
    } finally {
      data.fill(0);
    }
  }

  async read(
    input: ExternalAppDataBinding,
    partition: string,
    resourceKey: string
  ): Promise<Uint8Array | null> {
    const binding = bindingSchema.parse(input);
    this.validateScope(partition, resourceKey);
    let plaintext: Uint8Array | null = null;
    try {
      await this.credentials.transactRecord(
        binding.tenantId,
        this.address(binding),
        async (current, reader) => {
          await this.authorize(binding, 'read', { partition, resourceKey }, reader);
          const record = recordOf(current, binding);
          const key = keyOf(record);
          try {
            const sealed = await this.storage.read(
              binding.installationId,
              partition,
              resourceKey,
              reader
            );
            await this.authorize(binding, 'read', { partition, resourceKey }, reader);
            if (sealed !== null) {
              const opened = unseal(
                binding,
                partition,
                externalAppResourceHash(resourceKey),
                sealed,
                record,
                resourceKey
              );
              try {
                plaintext = new Uint8Array(opened.bytes);
              } finally {
                opened.bytes.fill(0);
              }
            }
          } finally {
            key.fill(0);
          }
          return undefined;
        }
      );
      // The transaction may yield at commit time.
      await this.authorize(binding, 'read', { partition, resourceKey });
      const current = recordOf(
        await this.credentials.readRecord(binding.tenantId, this.address(binding)),
        binding
      );
      if (current.state !== 'active') throw new Error('external_app_data_revoked');
      await this.authorize(binding, 'read', { partition, resourceKey });
      return plaintext;
    } catch (error) {
      (plaintext as Uint8Array | null)?.fill(0);
      throw error;
    }
  }

  async destroy(input: ExternalAppDataBinding): Promise<void> {
    const binding = bindingSchema.parse(input);
    await this.mutateKey(binding, 'destroy', async (current) => {
      recordOf(current, binding);
      // Publish deny/key removal BEFORE attempting fallible data cleanup.
      return { version: 1, state: 'destroyed', binding };
    });
    await this.storage.clear(binding.installationId);
  }

  /** Management-only maintenance. Publish both keys before replacing any row;
   * an interrupted pass leaves every row readable and a retry resumes the same
   * key. Scanning restarts at the beginning, so no independent progress
   * authority is needed. Old v1 records require original names solely to authenticate old AAD.
   * Returning complete concerns live rows only, never retained backup erasure. */
  async rotate(
    input: ExternalAppDataBinding,
    legacyResources: readonly { partition: string; resourceKey: string }[] = []
  ): Promise<{ complete: true; reencrypted: number }> {
    const binding = bindingSchema.parse(input);
    const scan = this.storage.scan?.bind(this.storage),
      replace = this.storage.replace?.bind(this.storage);
    if (!scan || !replace) throw new Error('external_app_data_rotation_unsupported');
    if (legacyResources.length > 10000)
      throw new Error('external_app_data_legacy_resources_invalid');
    const legacy = new Map<string, string>();
    for (const entry of legacyResources) {
      this.validateScope(entry.partition, entry.resourceKey);
      const locator = JSON.stringify([entry.partition, externalAppResourceHash(entry.resourceKey)]);
      if (legacy.has(locator)) throw new Error('external_app_data_legacy_resources_invalid');
      legacy.set(locator, entry.resourceKey);
    }
    const mutate = (task: (current: unknown, reader?: CredentialReader) => Promise<unknown>) =>
      this.withCommit(binding, 'rotate', { partition: '' }, undefined, () =>
        this.credentials.transactRecord(
          binding.tenantId,
          this.address(binding),
          (current, reader) =>
            this.withCommit(binding, 'rotate', { partition: '' }, reader, async () => {
              await this.authorize(binding, 'rotate', { partition: '' }, reader);
              const next = await task(current, reader);
              await this.authorize(binding, 'rotate', { partition: '' }, reader);
              return next;
            })
        )
      );
    const prepared = recordOf(
      await mutate(async (current) => {
        const record = recordOf(current, binding);
        keyOf(record).fill(0);
        if (record.state !== 'active') throw new Error('external_app_data_revoked');
        if (record.version === 2 && record.rotation) return undefined;
        const key = randomBytes(32);
        try {
          return {
            version: 2,
            state: 'active',
            binding,
            key: key.toString('base64'),
            rotation: { previousKey: record.key }
          };
        } finally {
          key.fill(0);
        }
      }),
      binding
    );
    if (prepared.state !== 'active') throw new Error('external_app_data_revoked');
    let reencrypted = 0;
    let after: ExternalAppDataPosition | undefined;
    // One transaction per page. Every write since the first step seals with the
    // new key, so a pass that reaches the end leaves no row under the old one.
    for (let last = false; !last;) {
      let replaced = 0;
      let reached = after;
      await mutate(async (current, reader) => {
        replaced = 0;
        reached = after;
        const record = recordOf(current, binding);
        const key = keyOf(record);
        try {
          if (record.state !== 'active' || record.key !== prepared.key)
            throw new Error('external_app_data_rotation_superseded');
          if (record.version !== 2 || !record.rotation) {
            last = true;
            return undefined;
          }
          const target = fingerprint(key);
          const rows = await scan(binding.installationId, reached, reader);
          if (rows.length > EXTERNAL_APP_DATA_PAGE_SIZE)
            throw new Error('external_app_data_scan_invalid');
          await this.authorize(binding, 'rotate', { partition: '' }, reader);
          for (const row of rows) {
            partitionSchema.parse(row.partition);
            if (
              !/^[a-f0-9]{64}$/.test(row.resourceHash) ||
              (reached &&
                (row.partition < reached.partition ||
                  (row.partition === reached.partition &&
                    row.resourceHash <= reached.resourceHash)))
            )
              throw new Error('external_app_data_scan_invalid');
            // The compare-and-set refuses a row another writer replaced meanwhile.
            const opened = unseal(
              binding,
              row.partition,
              row.resourceHash,
              row.sealed,
              record,
              legacy.get(JSON.stringify([row.partition, row.resourceHash]))
            );
            try {
              if (opened.keyId !== target) {
                await replace(
                  binding.installationId,
                  row,
                  seal(binding, row.partition, row.resourceHash, key, opened.bytes),
                  reader
                );
                replaced++;
              }
            } finally {
              opened.bytes.fill(0);
            }
            await this.authorize(binding, 'rotate', { partition: '' }, reader);
            reached = { partition: row.partition, resourceHash: row.resourceHash };
          }
          if (rows.length === EXTERNAL_APP_DATA_PAGE_SIZE) return undefined;
          last = true;
          return { version: 2, state: 'active', binding, key: record.key };
        } finally {
          key.fill(0);
        }
      });
      reencrypted += replaced;
      after = reached;
    }
    return { complete: true, reencrypted };
  }

  async clearPrivatePartition(input: ExternalAppDataBinding, partition: string): Promise<void> {
    const binding = bindingSchema.parse(input);
    z.uuidv7().parse(partition);
    await this.credentials.transactRecord(
      binding.tenantId,
      this.address(binding),
      async (current, reader) => {
        await this.authorize(binding, 'clear-private', { partition }, reader);
        keyOf(recordOf(current, binding)).fill(0);
        await this.withCommit(binding, 'clear-private', { partition }, reader, async () => {
          await this.storage.clear(binding.installationId, partition, reader);
        });
        return undefined;
      }
    );
  }

  /** Key creation/removal changes recoverability. Authorization inside the
   * mutation alone does not fence its commit: both guards enclose it. */
  private mutateKey(
    binding: ExternalAppDataBinding,
    action: 'provision' | 'destroy',
    mutate: (current: unknown) => Promise<unknown>
  ): Promise<unknown> {
    const scope = { partition: '' };
    return this.withCommit(binding, action, scope, undefined, () =>
      this.credentials.transactRecord(binding.tenantId, this.address(binding), (current, reader) =>
        this.withCommit(binding, action, scope, reader, async () => {
          await this.authorize(binding, action, scope, reader);
          const next = await mutate(current);
          await this.authorize(binding, action, scope, reader);
          return next;
        })
      )
    );
  }

  private address(binding: ExternalAppDataBinding) {
    return credentialKey('external-app-data-key', binding.installationId);
  }
  private validateScope(partition: string, resourceKey: string): void {
    partitionSchema.parse(partition);
    resourceSchema.parse(resourceKey);
  }
}
