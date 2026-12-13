import { SqliteDatabase } from '@keeco/storage';
import type { PluginRegistration } from './mount.js';

declare module '@keeco/cordis' {
  interface Context {
    sqliteDatabase: SqliteDatabase;
  }
}

/**
 * The single SQLite owner composition. Every local profile (desktop-lite,
 * personal-local) mounts THIS module — never a second SqliteDatabase.open of
 * the same file — so the OS owner lock, command queue, domain migrations and
 * logical coordination keys all live in one process-wide authority.
 */
export function sqliteOwnerRegistration(
  filename: string,
  beforePublish?: (database: SqliteDatabase) => Promise<void>
): PluginRegistration {
  return {
    name: '@keeco/storage-sqlite',
    plugin: {
      name: 'keeco-storage-sqlite',
      provide: ['sqliteDatabase'],
      async apply(ctx) {
        const db = await SqliteDatabase.open(filename);
        ctx.effect(() => () => db.close(), 'sqlite-owner');
        await beforePublish?.(db);
        ctx.provide('sqliteDatabase', db);
      }
    }
  };
}
