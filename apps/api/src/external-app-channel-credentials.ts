import { z } from 'zod';
import { appStoreOwnerSchema } from '@keeco/contracts';
import {
  ChannelError,
  type ChannelCredentialsReader,
  type ChannelCredentialsView,
  type ChannelProvider
} from '@keeco/channels';
import { credentialKey, type CredentialStore, type CredentialReader } from '@keeco/credentials';

const identifier = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => Buffer.from(value, 'utf8').toString('utf8') === value)
  .refine((value) =>
    [...value].every(
      (character) =>
        character.charCodeAt(0) > 32 && character.charCodeAt(0) !== 127 && !/\s/.test(character)
    )
  );
const bindingSchema = z.strictObject({
  owner: appStoreOwnerSchema,
  tenantId: identifier,
  installationId: z.uuidv7(),
  provider: z.literal('feishu'),
  providerAppId: z.uuidv7(),
  externalAccountId: z.uuidv7(),
  appId: identifier
});
export type ExternalAppChannelBinding = z.infer<typeof bindingSchema>;

const configurationSchema = z.strictObject({
  appId: identifier,
  verificationToken: z.string().max(8192),
  encryptKey: z.string().max(8192),
  botOpenId: z.string().max(200),
  groupMentions: z.boolean(),
  timestampWindowSec: z.number().int().min(1).max(86400),
  agentId: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
});
/** App secrets remain exclusively in the existing provider-app credential record. */
export type ExternalAppChannelConfiguration = z.infer<typeof configurationSchema>;
const recordSchema = z.strictObject({
  version: z.literal(1),
  binding: bindingSchema,
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  grant: configurationSchema
});
type ChannelRecord = z.infer<typeof recordSchema>;
const authoritySchema = z.strictObject({
  generation: identifier,
  appCredentialTenantId: identifier
});
export type ExternalAppChannelAuthority = z.infer<typeof authoritySchema>;

/** Host-only dependency, bound to the authenticated actor. EVERY call checks
 * the exact owner/tenant/installation/provider-app/external-account association,
 * installation lifecycle and current channel permission. Read the current
 * provider-app row to verify binding.appId and derive its credential partition.
 * generation comes from those existing authorities, never this module's CAS
 * revision. No frontend assertion or channel payload can establish authority. */
export type ExternalAppChannelAuthorize = (
  binding: ExternalAppChannelBinding,
  action: 'provision' | 'read',
  reader?: CredentialReader
) => Promise<ExternalAppChannelAuthority>;

/** Both guards enclose the credential commit. Given a reader, the guard
 * checks and holds authority through that open transaction alone. The host
 * must keep the authority fence effective until commit. This is an adapter to existing authority, not a new permission store. */
export type ExternalAppChannelProvisionGuard = <T>(
  binding: ExternalAppChannelBinding,
  reader: CredentialReader | undefined,
  task: () => Promise<T>
) => Promise<T>;

export function externalAppChannelCredentialKey(installationId: string) {
  return credentialKey('channel-feishu', z.uuidv7().parse(installationId));
}

function unavailable(): ChannelError {
  return new ChannelError(
    'channel_event_credentials',
    'External application channel credentials are unavailable.'
  );
}

function identity(binding: ExternalAppChannelBinding): string {
  return JSON.stringify([
    binding.installationId,
    binding.tenantId,
    binding.owner.kind,
    binding.owner.id,
    binding.provider,
    binding.providerAppId,
    binding.externalAccountId,
    binding.appId
  ]);
}

/** Unregistered, installation-bound credential reader. A successful read does
 * NOT authorize a later send: routing and every actual outbound request still
 * need the existing final installation/resource/actor authority fence. */
export class ExternalAppChannelCredentials implements ChannelCredentialsReader {
  private readonly binding: ExternalAppChannelBinding;
  private readonly credentials: CredentialStore;
  private readonly authorize: ExternalAppChannelAuthorize;
  private readonly withProvisionAuthority: ExternalAppChannelProvisionGuard;

  constructor(options: {
    binding: ExternalAppChannelBinding;
    credentials: CredentialStore;
    authorize: ExternalAppChannelAuthorize;
    withProvisionAuthority: ExternalAppChannelProvisionGuard;
  }) {
    try {
      const binding = bindingSchema.parse(options.binding);
      Object.freeze(binding.owner);
      this.binding = Object.freeze(binding);
      if (
        typeof options.authorize !== 'function' ||
        typeof options.withProvisionAuthority !== 'function'
      )
        throw unavailable();
      this.credentials = options.credentials;
      this.authorize = options.authorize;
      this.withProvisionAuthority = options.withProvisionAuthority;
    } catch {
      throw unavailable();
    }
  }

  private async authority(action: 'provision' | 'read', reader?: CredentialReader) {
    return authoritySchema.parse(await this.authorize(this.binding, action, reader));
  }

  private sameAuthority(before: ExternalAppChannelAuthority, after: ExternalAppChannelAuthority) {
    if (
      before.generation !== after.generation ||
      before.appCredentialTenantId !== after.appCredentialTenantId
    )
      throw unavailable();
  }

  private record(value: unknown): ChannelRecord {
    const record = recordSchema.parse(value);
    if (
      identity(record.binding) !== identity(this.binding) ||
      record.grant.appId !== this.binding.appId
    )
      throw unavailable();
    return record;
  }

  /** Explicit trusted provisioning; null requires absence, a number requires
   * that exact configuration revision. Never overwrites another binding. */
  async provision(
    configuration: ExternalAppChannelConfiguration,
    expectedRevision: number | null
  ): Promise<number> {
    try {
      const grant = configurationSchema.parse(configuration);
      const expected = z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER - 1)
        .nullable()
        .parse(expectedRevision);
      if (grant.appId !== this.binding.appId) throw unavailable();
      const key = externalAppChannelCredentialKey(this.binding.installationId);
      const result = await this.withProvisionAuthority(this.binding, undefined, () =>
        this.credentials.transactRecord(this.binding.tenantId, key, (current, reader) =>
          this.withProvisionAuthority(this.binding, reader, async () => {
            const before = await this.authority('provision', reader);
            const previous = current === undefined ? null : this.record(current);
            if ((previous?.revision ?? null) !== expected) throw unavailable();
            const next: ChannelRecord = {
              version: 1,
              binding: this.binding,
              revision: (previous?.revision ?? 0) + 1,
              grant
            };
            this.sameAuthority(before, await this.authority('provision', reader));
            return next;
          })
        )
      );
      return this.record(result).revision;
    } catch {
      throw unavailable();
    }
  }

  async resolve(provider: ChannelProvider): Promise<ChannelCredentialsView | null> {
    try {
      if (provider !== this.binding.provider) throw unavailable();
      const before = await this.authority('read');
      const key = externalAppChannelCredentialKey(this.binding.installationId);
      const first = await this.credentials.readRecord(this.binding.tenantId, key);
      if (first === undefined) {
        if ((await this.credentials.readRecord(this.binding.tenantId, key)) !== undefined)
          throw unavailable();
        this.sameAuthority(before, await this.authority('read'));
        return null;
      }
      const record = this.record(first);
      const appKey = credentialKey('provider-app', this.binding.providerAppId);
      const secretSchema = z.strictObject({ clientSecret: z.string().min(1).max(8192) });
      const secret = secretSchema.parse(
        await this.credentials.readRecord(before.appCredentialTenantId, appKey)
      );
      this.sameAuthority(before, await this.authority('read'));
      const latest = this.record(await this.credentials.readRecord(this.binding.tenantId, key));
      const latestSecret = secretSchema.parse(
        await this.credentials.readRecord(before.appCredentialTenantId, appKey)
      );
      if (
        JSON.stringify(record) !== JSON.stringify(latest) ||
        secret.clientSecret !== latestSecret.clientSecret
      )
        throw unavailable();
      this.sameAuthority(before, await this.authority('read'));
      return {
        tenantId: this.binding.tenantId,
        provider: this.binding.provider,
        ...record.grant,
        appSecret: latestSecret.clientSecret
      };
    } catch {
      throw unavailable();
    }
  }
}
