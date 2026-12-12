/**
 * Warm data-root template for full personal-local host tests.
 *
 * A cold boot over an empty data root must install every shipped plugin and
 * retain the builtin optimization code closure: on a quiet machine that is
 * ~49s and ~24k SQL statements before any test logic runs. A second boot over
 * the same root is ~5s because all of that is one-time.
 *
 * Tests that `mkdtemp` a fresh root therefore pay the cold cost on every run,
 * which on its own eats most of a 90s budget. This helper builds the root once
 * and caches it under the repo's git-ignored `/.cache` together with the host
 * key that sealed it, then hands each caller a private copy so tests stay
 * isolated. The cache outlives the process on purpose: a per-process temp dir
 * would rebuild the template on every `vitest` invocation. Its name carries a
 * fingerprint of the host sources, so a template never outlives the code that
 * built it.
 *
 * The template is bound to its host key: rows sealed with one key cannot be
 * opened with another (`Ciphertext did not authenticate under any keyring
 * slot`). The key travels with the template for that reason, and a host that
 * boots a copy under its own key receives the template key as a retired slot.
 * The data root itself is portable — blob keys are digest-relative and the
 * optimization-code closure materializes under the root, so copying the
 * directory is enough.
 */

import { createHash, randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { TEMPLATE_PREFIX, sourceFingerprint, templateRoot } from './warm-template-location.js';
import { ensureImmutableDirectory } from './immutable-directory-cache.js';
import { configSchema } from '@keeco/config';
import {
  startPersonalLocal as startColdPersonalLocal,
  type LocalHostKeyChannel,
  type PersonalLocalRuntime
} from '../../apps/api/src/local-entry.js';

/** One in-memory key slot, reconstructed from bytes so a copied root stays openable. */
export interface WarmHostKey {
  id: string;
  state(): Promise<'available'>;
  current(): Promise<{ keyId: string; key: Uint8Array }>;
  historical(): Promise<null>;
  close(): Promise<void>;
}

function hostKeyFromBytes(key: Uint8Array, keyId: string): WarmHostKey {
  return {
    id: keyId,
    state: async () => 'available' as const,
    current: async () => ({ keyId, key: new Uint8Array(key) }),
    historical: async () => null,
    close: async () => {}
  };
}

function templateLocation(name: string) {
  const base = templateRoot(name);
  return {
    root: base,
    data: join(base, 'snapshot'),
    keyFile: join(base, 'host.key')
  };
}

async function readTemplateKey(keyFile: string): Promise<WarmHostKey> {
  const raw = JSON.parse(await readFile(keyFile, 'utf8')) as { keyId: string; key: string };
  return hostKeyFromBytes(Buffer.from(raw.key, 'base64'), raw.keyId);
}

/** Avoid duplicate builds within this module; publication also tolerates other processes. */
const builds = new Map<string, Promise<WarmHostKey>>();

async function buildTemplate(name: string, staging: string): Promise<void> {
  const keyBytes = randomBytes(32);
  const keyId = createHash('sha256').update(keyBytes).digest('hex').slice(0, 16);
  const key = hostKeyFromBytes(keyBytes, keyId);
  const source = await mkdtemp(join(tmpdir(), `keeco-warm-build-${name}-`));
  try {
    const host = await startColdPersonalLocal(
      configSchema.parse({
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'warm_template'
        },
        personal: { dataRoot: join(source, 'data') },
        artifacts: { directory: join(source, 'attachments') },
        logging: { level: 'silent' }
      }),
      {
        admissionRuns: true,
        userTerminalHome: join(source, 'home'),
        hostKey: key
      }
    );
    await host.close();
    await cp(source, join(staging, 'snapshot'), { recursive: true });
    await writeFile(
      join(staging, 'host.key'),
      JSON.stringify({ keyId, key: Buffer.from(keyBytes).toString('base64') }),
      { mode: 0o600 }
    );
  } finally {
    await rm(source, { recursive: true, force: true });
  }
}

async function ensureTemplate(name: string): Promise<WarmHostKey> {
  const location = templateLocation(name);
  await mkdir(join(location.root, '..'), { recursive: true });
  let pending = builds.get(name);
  if (!pending) {
    pending = (async () => {
      await ensureImmutableDirectory(location.root, async (staging) => {
        await buildTemplate(name, staging);
        // Templates of other source states can never be opened again.
        const cache = resolve(location.root, '..');
        for (const entry of await readdir(cache))
          if (
            entry.startsWith(TEMPLATE_PREFIX) &&
            !entry.includes('.building-') &&
            !entry.endsWith(`-${sourceFingerprint()}`)
          )
            await rm(join(cache, entry), { recursive: true, force: true });
      });
      // Read the published winner's key, which may belong to another process.
      return readTemplateKey(location.keyFile);
    })().finally(() => builds.delete(name));
    builds.set(name, pending);
  }
  return pending;
}

export async function prepareWarmTemplate(): Promise<void> {
  await ensureTemplate('default');
}

export interface WarmPersonalLocal {
  root: string;
  host: PersonalLocalRuntime;
  cleanup(): Promise<void>;
}

/**
 * Copy a warmed data root into a fresh temp directory and boot it with the
 * template's host key. The first call in a process pays the cold-build cost;
 * every later call is a ~5s warm boot over a private copy.
 *
 * `name` lets suites that need different preinstalled plugins keep separate
 * templates; most callers can share the default.
 */
export async function openWarmPersonalLocal(
  name = 'default',
  options: { cookieName?: string } = {}
): Promise<WarmPersonalLocal> {
  const key = await ensureTemplate(name);
  const location = templateLocation(name);
  const root = await mkdtemp(join(tmpdir(), `keeco-warm-open-${name}-`));
  await rm(root, { recursive: true, force: true });
  await cp(location.data, root, { recursive: true });
  const host = await startColdPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: options.cookieName ?? 'isolated_declarations'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: key
    }
  );
  return {
    root,
    host,
    async cleanup() {
      try {
        await host.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  };
}

function withRetiredKey(
  channel: LocalHostKeyChannel,
  retired: { keyId: string; key: Uint8Array }
): LocalHostKeyChannel {
  return new Proxy(channel, {
    get(target, property) {
      if (property === 'retiredKeyIds')
        return async () => [...((await target.retiredKeyIds?.()) ?? []), retired.keyId];
      if (property === 'historical')
        return async (keyId: string) =>
          keyId === retired.keyId
            ? { keyId, key: new Uint8Array(retired.key) }
            : target.historical(keyId);
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

/**
 * `startPersonalLocal` for isolated tests: an empty data root starts as a
 * private copy of the warm template instead of installing every shipped
 * plugin again. The caller keeps its own host key and therefore its own host
 * identity. Import the entry itself in a test of the first boot;
 * KEECO_TEST_COLD_HOST=1 makes every caller boot cold.
 */
export const startPersonalLocal: typeof startColdPersonalLocal = async (config, options = {}) => {
  const dataRoot = config.personal?.dataRoot;
  if (
    process.env.KEECO_TEST_COLD_HOST === '1' ||
    !options.hostKey ||
    !dataRoot ||
    config.identity.mode !== 'local-default'
  )
    return startColdPersonalLocal(config, options);
  const template = await (await ensureTemplate('default')).current();
  const entries = await readdir(dataRoot).catch(() => []);
  if (!entries.length)
    await cp(join(templateLocation('default').data, 'data'), dataRoot, { recursive: true });
  return startColdPersonalLocal(config, {
    ...options,
    hostKey: withRetiredKey(options.hostKey, template)
  });
};
