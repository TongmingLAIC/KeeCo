import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { rcompare, valid } from 'semver';
import { z } from 'zod';

export const consoleReleaseKey = z.enum(['platform-console', 'tenant-console']);
export type ConsoleReleaseKey = z.infer<typeof consoleReleaseKey>;

export function consoleProduct(key: ConsoleReleaseKey) {
  return {
    key,
    packageKey: '@keeco/plugins/' + key,
    installationScope:
      key === 'platform-console' ? ('deployment' as const) : ('enterprise' as const)
  };
}

const version = z
  .string()
  .max(128)
  .refine((value) => valid(value) === value);
const copy = z.strictObject({ 'zh-CN': z.string().min(1), en: z.string().min(1) });
const manifest = z.strictObject({
  key: consoleReleaseKey,
  installationId: z.uuidv7().optional(),
  version,
  hostAbi: z.literal('keeco-console-v1'),
  hostScope: z.enum(['deployment', 'enterprise']),
  name: copy,
  summary: copy,
  icon: z
    .string()
    .max(48 * 1024)
    .regex(/^data:image\/svg\+xml;base64,[A-Za-z0-9+/]+=*$/),
  menu: z.strictObject({
    applications: z.array(z.record(z.string(), z.unknown())),
    aliases: z.record(z.string(), z.unknown())
  }),
  moduleId: z.string(),
  format: z.literal('keeco-client-v1'),
  entry: z.literal('client.js'),
  external: z.array(z.string().regex(/^@?[\w.-]+(?:\/[\w.-]+)*$/)).max(128),
  scriptIntegrity: z.string().regex(/^sha256-[A-Za-z0-9+/]{43}=$/)
});

export type ConsoleRelease = z.infer<typeof manifest> & {
  packageKey: string;
  digest: string;
  script: Buffer;
};

const maxBytes = 32 * 1024 * 1024;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest();
export const consoleScriptIntegrity = (bytes: Buffer) => 'sha256-' + hash(bytes).toString('base64');

export async function consolePublisher(path: string): Promise<KeyObject> {
  const pem = await readFile(path, 'utf8');
  if (!pem.startsWith('-----BEGIN PUBLIC KEY-----')) throw Error('Expected a public key PEM');
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Expected an Ed25519 public key');
  return key;
}

/** The first line signs the complete manifest, including the digest of all remaining bytes. */
export function verifyConsolePackage(bytes: Buffer, publisher: KeyObject): ConsoleRelease {
  const split = bytes.indexOf(10);
  if (bytes.length > maxBytes || split <= 0 || split > 512 * 1024)
    throw Error('Invalid console package size');
  const header = bytes.subarray(0, split);
  const envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(header));
  const { payload, signature } = envelope;
  if (
    publisher.asymmetricKeyType !== 'ed25519' ||
    typeof signature !== 'string' ||
    !/^[A-Za-z0-9+/]{86}==$/.test(signature) ||
    Buffer.from(signature, 'base64').toString('base64') !== signature ||
    !Buffer.from(JSON.stringify({ payload, signature })).equals(header) ||
    !verify(null, Buffer.from(JSON.stringify(payload)), publisher, Buffer.from(signature, 'base64'))
  )
    throw Error('Untrusted console package signature');
  const metadata = manifest.parse(payload);
  const { packageKey, installationScope } = consoleProduct(metadata.key);
  const script = bytes.subarray(split + 1);
  const prefix = Buffer.from(
    'window.__ModuleLoader__.load({id:"' + packageKey + '",factory(require){'
  );
  if (
    metadata.moduleId !== packageKey ||
    metadata.hostScope !== installationScope ||
    new Set(metadata.external).size !== metadata.external.length ||
    !script.subarray(0, prefix.length).equals(prefix) ||
    metadata.scriptIntegrity !== consoleScriptIntegrity(script)
  )
    throw Error('Console script or identity mismatch');
  new Script(new TextDecoder('utf-8', { fatal: true }).decode(script), {
    filename: metadata.entry
  });
  return { ...metadata, packageKey, digest: 'sha256:' + hash(bytes).toString('hex'), script };
}

type Cache = Map<string, { identity: string; release: ConsoleRelease }>;

async function readConsolePackage(path: string, publisher: KeyObject, cache: Cache) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || stat.size > maxBytes) throw Error('Invalid console package file');
    const identity = [
      publisher.export({ type: 'spki', format: 'der' }).toString('base64'),
      stat.dev,
      stat.ino,
      stat.size,
      stat.mtimeNs,
      stat.ctimeNs
    ].join(':');
    const previous = cache.get(path);
    if (previous?.identity === identity) return previous.release;
    const release = verifyConsolePackage(await file.readFile(), publisher);
    if (cache.size >= 12) cache.delete(cache.keys().next().value!);
    cache.set(path, { identity, release });
    return release;
  } finally {
    await file.close();
  }
}

export interface ConsoleReleases {
  list(): Promise<ConsoleRelease[]>;
  get(key: ConsoleReleaseKey, digest: string): Promise<ConsoleRelease | undefined>;
}

type Source = { directory: string; publicKey: string; operators?: readonly string[] };

async function directories(root: string) {
  try {
    if (!(await lstat(root)).isDirectory()) throw Error('Invalid console source directory');
    return await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function openConsoleReleases(config?: Source, strict = false): ConsoleReleases {
  const cache: Cache = new Map();
  function unavailable(error: unknown) {
    if (strict) throw error;
    return undefined;
  }
  async function scan(keys: readonly ConsoleReleaseKey[], pin?: string) {
    const releases: ConsoleRelease[] = [];
    if (!config) return releases;
    const publisher = await consolePublisher(config.publicKey).catch(unavailable);
    if (!publisher) return releases;
    for (const key of keys) {
      const root = join(config.directory, key);
      const entries = await directories(root).catch(unavailable);
      if (!entries) continue;
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        try {
          if (!entry.isDirectory() || !version.safeParse(entry.name).success)
            throw Error('Invalid console release directory');
          const dir = join(root, entry.name);
          const files = await directories(dir);
          const file = files[0];
          if (
            files.length !== 1 ||
            !file?.isFile() ||
            !/^[a-f0-9]{64}\.keeco-console$/.test(file.name)
          )
            throw Error('Expected one content-addressed console package');
          const digest = 'sha256:' + file.name.split('.')[0];
          if (pin && pin !== digest) continue;
          const release = await readConsolePackage(join(dir, file.name), publisher, cache);
          if (release.key !== key || release.version !== entry.name || release.digest !== digest)
            throw Error('Console release path mismatch');
          releases.push(release);
          if (pin) return releases;
        } catch (error) {
          // A broken upgrade must not take a separately pinned, valid version offline.
          if (strict)
            throw Error('Invalid console release: ' + key + '/' + entry.name, { cause: error });
        }
      }
    }
    return releases.sort((a, b) => a.key.localeCompare(b.key) || rcompare(a.version, b.version));
  }
  return {
    list: () => scan(consoleReleaseKey.options),
    async get(key, digest) {
      if (!consoleReleaseKey.safeParse(key).success || !/^sha256:[a-f0-9]{64}$/.test(digest))
        return undefined;
      return (await scan([key], digest))[0];
    }
  };
}
