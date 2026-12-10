import {
  LocalOwnerStore,
  openSqliteLocalOwnerStore,
  type LocalOwnerStoreOptions
} from '@keeco/identity';
import type { PluginRegistration } from './mount.js';

declare module '@keeco/cordis' {
  interface Context {
    device: LocalOwnerStore;
  }
}

/** The trusted host creates its owner before any personal business store opens. */
export function deviceOwnerRegistration(options: LocalOwnerStoreOptions): PluginRegistration {
  return {
    name: '@keeco/identity/device',
    plugin: {
      name: 'keeco-identity-device',
      inject: ['sqliteDatabase'],
      provide: ['device'],
      async apply(ctx) {
        const owner = await openSqliteLocalOwnerStore(ctx.sqliteDatabase, options);
        await owner.ensure();
        ctx.provide('device', owner);
      }
    }
  };
}
