import {
  CredentialError,
  credentialKeyId,
  credentialKeyScope,
  type CredentialKey,
  type CredentialRecordEntry,
  type CredentialRecordInfo,
  type CredentialStore,
  type OpenedCredential
} from '@keeco/credentials';
import { ChannelError, channelProviderFromName } from './types.js';
import type { ChannelCredentialsReader } from './credentials.js';
import {
  CHANNEL_CREDENTIAL_INSTALLATION,
  channelCredentialKey,
  channelGrantFromView
} from './credential-grant.js';

/**
 * The credential service channel plugins inject. Sealed grants live in the
 * record store. A historical channel_credentials row is visible through the
 * same read when that installation has no grant yet.
 */
export class ChannelCredentialSource implements CredentialStore {
  constructor(
    private readonly records: CredentialStore | null,
    private readonly legacy: ChannelCredentialsReader | null,
    private readonly providers: readonly string[] = []
  ) {}

  prepareRecord(tenantId: string, key: CredentialKey, payload: unknown) {
    if (!this.records)
      throw new CredentialError('credential_readonly', 'Credential records are read-only.');
    return this.records.prepareRecord(tenantId, key, payload);
  }

  async readRecord(tenantId: string, key: CredentialKey): Promise<unknown | undefined> {
    const stored = await this.sealed(() => this.records!.readRecord(tenantId, key), undefined);
    if (stored !== undefined) return stored;
    const opened = await this.openLegacy(key, tenantId);
    return opened?.tenantId === tenantId ? opened.payload : undefined;
  }

  async describeRecord(tenantId: string, key: CredentialKey): Promise<CredentialRecordInfo> {
    const stored = await this.sealed(() => this.records!.describeRecord(tenantId, key), {
      configured: false,
      writable: false
    });
    if (stored.configured) return { configured: true, writable: this.records !== null };
    const opened = await this.openLegacy(key, tenantId);
    return {
      configured: opened?.tenantId === tenantId,
      writable: this.records !== null
    };
  }

  async listRecords(tenantId: string): Promise<readonly CredentialRecordEntry[]> {
    const listed = [...(await this.sealed(() => this.records!.listRecords(tenantId), []))];
    const seen = new Set(listed.map((entry) => entry.key));
    for (const provider of this.providers) {
      const key = channelCredentialKey(provider);
      if (seen.has(key)) continue;
      const opened = await this.openLegacy(key, tenantId);
      if (opened?.tenantId === tenantId) listed.push({ key });
    }
    return listed.sort((left, right) => left.key.localeCompare(right.key));
  }

  modifyRecord(
    tenantId: string,
    key: CredentialKey,
    mutate: (current: unknown | undefined) => Promise<unknown | undefined> | unknown | undefined
  ): Promise<unknown | undefined> {
    if (!this.records) {
      throw new CredentialError(
        'credential_readonly',
        'Credential records can be written only when the secrets box is configured.'
      );
    }
    return this.records.modifyRecord(tenantId, key, mutate);
  }

  transactRecord(
    tenantId: string,
    key: CredentialKey,
    work: Parameters<CredentialStore['transactRecord']>[2]
  ): Promise<unknown | undefined> {
    if (!this.records)
      throw new CredentialError('credential_readonly', 'Credential records are read-only.');
    return this.records.transactRecord(tenantId, key, work);
  }

  deleteRecord(tenantId: string, key: CredentialKey): Promise<void> {
    if (!this.records) {
      throw new CredentialError(
        'credential_readonly',
        'Credential records can be written only when the secrets box is configured.'
      );
    }
    return this.records.deleteRecord(tenantId, key);
  }

  deleteRecordIf(
    tenantId: string,
    key: CredentialKey,
    guard: () => Promise<boolean> | boolean
  ): Promise<boolean> {
    if (!this.records)
      throw new CredentialError('credential_readonly', 'Credential records are read-only.');
    return this.records.deleteRecordIf(tenantId, key, guard);
  }

  async readSole(key: CredentialKey): Promise<OpenedCredential | undefined> {
    const stored = await this.sealed(() => this.records!.readSole(key), undefined);
    if (stored) return stored;
    return this.openLegacy(key);
  }

  private async openLegacy(
    key: CredentialKey,
    tenantId?: string
  ): Promise<OpenedCredential | undefined> {
    if (credentialKeyId(key) !== CHANNEL_CREDENTIAL_INSTALLATION || !this.legacy) return undefined;
    const provider = channelProviderFromName(credentialKeyScope(key));
    if (!provider || !this.providers.includes(provider)) return undefined;
    try {
      const view = await this.legacy.resolve(
        provider,
        tenantId === undefined ? undefined : { tenantId }
      );
      if (!view) return undefined;
      return { tenantId: view.tenantId, payload: channelGrantFromView(view) };
    } catch (error) {
      if (error instanceof ChannelError && error.code === 'channel_event_credentials') {
        throw new CredentialError(
          'credential_ambiguous',
          'More than one credential record matches this key.'
        );
      }
      throw error;
    }
  }

  private async sealed<T>(read: () => Promise<T>, absent: T): Promise<T> {
    if (!this.records) return absent;
    try {
      return await read();
    } catch (error) {
      if (isUndefinedTable(error)) return absent;
      throw error;
    }
  }
}

function isUndefinedTable(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '42P01'
  );
}
