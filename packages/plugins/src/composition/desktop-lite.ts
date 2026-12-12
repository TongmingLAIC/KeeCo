import type { Plugin } from '@keeco/cordis';
import {
  createSessionPersistencePlugin,
  exclusiveFileSessionPersistence
} from '@keeco/plugin-platform';
import {
  LocalOwnerStore,
  openSqliteLocalOwnerStore,
  DeviceAuthorizationStore,
  openSqliteDeviceAuthorizationStore,
  DeviceTrustStore,
  openSqliteDeviceTrustStore,
  type IdentityCryptoPort,
  type OutboundCredentialSealer
} from '@keeco/identity';
import { createCompositionPlugin, createCompositionRevision } from './preset.js';
import type { CompositionEntry } from './profiles/index.js';
import { sqliteOwnerRegistration } from './sqlite-owner.js';
import type { PluginRegistration } from './mount.js';

/** Storage slice of desktop-lite; this does not claim an identity, RunStore or
 * mobile implementation. Unsupported full-node capabilities are not mounted.
 * The SQLite owner itself is the shared single-owner module, not a private one. */
export const desktopLiteStorageProfile = [
  { id: 'storage-sqlite', name: '@keeco/storage-sqlite' },
  { id: 'session-persistence-sqlite', name: '@keeco/session-persistence-sqlite' },
  { id: 'desktop-lite-identity', name: '@keeco/desktop-lite-identity' }
] as const satisfies readonly CompositionEntry[];

/** Trusted local owner and remote device authorization share the host SQLite
 * owner. No account bootstrap, claim or account-merge writer is mounted. */
export interface DesktopLiteIdentityServices {
  readonly owner: LocalOwnerStore;
  readonly deviceAuthorization: DeviceAuthorizationStore;
  readonly deviceTrust: DeviceTrustStore;
}

export interface DesktopLiteIdentityOptions {
  readonly sessionTtlMs?: number;
  readonly deviceName?: string;
  readonly now?: () => Date;
  /** Non-Node hosts inject their portable capability; default = registry. */
  readonly crypto?: IdentityCryptoPort;
  /**
   * P1 repair: the host-keyring sealer for the
   * outbound credential registry. This plugin scope has no SecretsAccess (and
   * must not mint keys), so the host assembles the adapter and injects it.
   * Absent ⇒ outbound write/read refuse honestly with
   * OUTBOUND_SECRETS_UNAVAILABLE; the endpoint face keeps answering facts.
   */
  readonly outboundSealer?: OutboundCredentialSealer;
}

declare module '@keeco/cordis' {
  interface Context {
    desktopLiteIdentity: DesktopLiteIdentityServices;
  }
}

export function desktopLiteIdentityRegistration(
  options: DesktopLiteIdentityOptions = {}
): PluginRegistration {
  return {
    name: '@keeco/desktop-lite-identity',
    plugin: {
      name: 'keeco-desktop-lite-identity',
      inject: ['sqliteDatabase'],
      provide: ['desktopLiteIdentity', 'device'],
      async apply(ctx) {
        const db = ctx.sqliteDatabase;
        if (!options.outboundSealer) throw new Error('local_owner_host_key_required');
        const owner = await openSqliteLocalOwnerStore(db, {
          sessionTtlMs: options.sessionTtlMs ?? 10 * 60_000,
          deviceName: options.deviceName ?? 'KeeCo',
          sealer: options.outboundSealer,
          ...(options.now ? { now: options.now } : {}),
          ...(options.crypto ? { crypto: options.crypto } : {})
        });
        await owner.ensure();
        ctx.provide('device', owner);
        const deviceAuthorization = await openSqliteDeviceAuthorizationStore(db, {
          ...(options.now === undefined ? {} : { now: options.now }),
          ...(options.crypto === undefined ? {} : { crypto: options.crypto })
        });
        const deviceTrust = await openSqliteDeviceTrustStore(db, {
          ...(options.now === undefined ? {} : { now: options.now }),
          ...(options.crypto === undefined ? {} : { crypto: options.crypto }),
          ...(options.outboundSealer === undefined
            ? {}
            : { outboundSealer: options.outboundSealer })
        });
        ctx.provide('desktopLiteIdentity', {
          owner,
          deviceAuthorization,
          deviceTrust
        } satisfies DesktopLiteIdentityServices);
      }
    }
  };
}

export interface DesktopLiteStoragePluginOptions extends DesktopLiteIdentityOptions {
  /** Opt in to the identity slice; existing mounts are unchanged without it. */
  readonly identity?: boolean;
}

export function createDesktopLiteStoragePlugin(
  filename: string,
  options: DesktopLiteStoragePluginOptions = {}
): Plugin {
  const mountIdentity = options.identity === true;
  const entries: CompositionEntry[] = desktopLiteStorageProfile.map((entry) =>
    entry.id === 'desktop-lite-identity' && !mountIdentity
      ? { ...entry, disabled: true }
      : { ...entry }
  );
  const registrations: PluginRegistration[] = [
    sqliteOwnerRegistration(filename),
    {
      name: '@keeco/session-persistence-sqlite',
      plugin: {
        name: 'keeco-session-persistence-sqlite',
        inject: ['sqliteDatabase'],
        async apply(ctx) {
          await ctx.plugin(
            createSessionPersistencePlugin(exclusiveFileSessionPersistence(ctx.sqliteDatabase))
          );
        }
      }
    }
  ];
  if (mountIdentity) registrations.push(desktopLiteIdentityRegistration(options));
  return createCompositionPlugin(
    createCompositionRevision('desktop-lite-storage', entries),
    registrations
  );
}
