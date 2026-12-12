import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import {
  ArtifactService,
  FsBlobStore,
  SqlArtifactMetaStore,
  openSqliteArtifactMetaStore
} from '@keeco/artifacts';
import { newEntityId } from '@keeco/ids';
import { openLocalPluginHost } from '../apps/api/src/local-plugin-platform.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { registerPluginMarketRoutes } from '../apps/api/src/plugin-market.js';
import { registerStandardPluginRoutes } from '../apps/api/src/standard-plugin-import.js';

// What the creator center saves for a hand-written plugin: a manifest that names its own package.
const text = (content: string) => Buffer.from(content).toString('base64');
function starter(version: string) {
  return [
    {
      path: 'keeco.yaml',
      contentBase64: text(
        `apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata:\n  name: creator-starter\n  version: ${version}\n  title: 起始模板\nspec:\n  patches:\n    insert:\n      - id: keeco-creator-starter\n        name: creator-starter\n`
      )
    },
    {
      path: 'package.json',
      contentBase64: text(
        JSON.stringify({ name: 'creator-starter', version, type: 'module', main: 'index.js' })
      )
    },
    {
      path: 'index.js',
      contentBase64: text(
        "export default { name: 'keeco-creator-starter', inject: ['tools'], apply() {} };\n"
      )
    }
  ];
}

type Revision = {
  packageId: string;
  packageKey: string;
  digest: string;
  acquisition?: { channel: string };
};
type Entry = Revision & { origin: string; authored?: true };

const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
let root: string,
  db: SqliteDatabase,
  app: ReturnType<typeof Fastify>,
  key = 0;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-creator-plugins-'));
  db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  const owner = await ensureTestLocalOwner(db);
  Object.assign(actor, { tenantId: owner.tenantId, subjectId: owner.userId });
  app = Fastify();
  const meta = await openSqliteArtifactMetaStore(db);
  await openLocalPluginHost({
    product: {
      standardPlugins: (options) => registerStandardPluginRoutes(app, options),
      pluginMarket: (options) => registerPluginMarketRoutes(app, options)
    },
    app,
    database: db,
    artifacts: (references) =>
      new ArtifactService(
        meta,
        new FsBlobStore(join(root, 'assets')),
        undefined,
        undefined,
        references
      ),
    authority: {
      authorize: async (who) => who.subjectId === actor.subjectId && who.tenantId === actor.tenantId
    },
    resolveActor: async () => actor,
    publisher: () => null,
    authorizeRun: async () => false,
    ports: () => ({})
  });
});
afterEach(async () => {
  await app?.close();
  await db?.close();
  await rm(root, { recursive: true, force: true });
});

async function send(files: ReturnType<typeof starter>, body: Record<string, unknown> = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/standard-plugins/imports',
    payload: { idempotencyKey: `save-${++key}`, files, ...body }
  });
}
async function save(files: ReturnType<typeof starter>, body: Record<string, unknown> = {}) {
  const response = await send(files, body);
  expect(response.statusCode, response.body).toBe(200);
  return (response.json() as { revision: Revision }).revision;
}
async function catalog(): Promise<Entry[]> {
  const response = await app.inject({ method: 'GET', url: '/api/v1/standard-plugins/packages' });
  expect(response.statusCode, response.body).toBe(200);
  return (response.json() as { packages: Entry[] }).packages;
}
const works = (entries: Entry[]) => entries.filter((entry) => entry.authored);

it('lists a plugin saved from the creator center as developed by its user', async () => {
  const revision = await save(starter('1.0.0'), { authored: true });
  expect(revision.acquisition).toEqual({ channel: 'authored' });
  const [entry] = works(await catalog());
  expect(entry).toMatchObject({ packageKey: 'creator-starter', origin: 'user', authored: true });
});

it('keeps a plainly imported plugin out of the works', async () => {
  await save(starter('1.0.0'));
  expect(works(await catalog())).toEqual([]);
});

it('keeps the plugin a work across a release imported plainly later', async () => {
  const first = await save(starter('1.0.0'), { authored: true });
  await save(starter('2.0.0'), { expectedHeadDigest: first.digest });
  const entries = await catalog();
  expect(entries.map((entry) => entry.packageKey)).toEqual(['creator-starter', 'creator-starter']);
  expect(works(entries)).toHaveLength(2);
});

it('tells a save that adds a release to a plugin which release it follows', async () => {
  // This plugin carries an entry, so it is stored in the compiled bundle format.
  const first = await save(starter('1.0.0'), { authored: true });
  expect(first.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
  const refused = await send(starter('2.0.0'), { authored: true });
  expect(refused.statusCode, refused.body).toBe(409);
  expect((refused.json() as { error: unknown }).error).toEqual({
    code: 'archive_version_exists',
    expectedHeadDigest: first.digest
  });
  const next = await save(starter('2.0.0'), { authored: true, expectedHeadDigest: first.digest });
  expect(next).toMatchObject({ packageKey: 'creator-starter' });
  expect(next.digest).not.toBe(first.digest);
});

it('claims bytes that were imported plainly before the creator saved them', async () => {
  const plain = await save(starter('1.0.0'));
  expect(plain.acquisition).toEqual({ channel: 'local' });
  const claimed = await save(starter('1.0.0'), { authored: true });
  expect(claimed.packageId).toBe(plain.packageId);
  expect(works(await catalog())).toHaveLength(1);
});

it.each([false, true])(
  'reports an identical import before changing the installation and honors file removal (%s)',
  async (removeLocalFiles) => {
    const files = starter('1.0.0');
    const original = await save(files);
    const install = (packageId: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/standard-plugins/installations',
        payload: { packageId, scopeKind: 'user', idempotencyKey: 'install-' + packageId }
      });
    const installed = await install(original.packageId);
    expect(installed.statusCode, installed.body).toBe(200);
    const { id, controlVersion } = installed.json();
    const duplicate = await send(files, { checkForReplacement: true });
    expect(duplicate.statusCode, duplicate.body).toBe(409);
    expect(duplicate.json().error).toMatchObject({
      code: 'archive_version_exists',
      expectedHeadDigest: original.digest,
      alreadyInstalled: true,
      installation: { id, packageId: original.packageId, controlVersion }
    });

    const removed = await app.inject({
      method: 'POST',
      url: '/api/v1/standard-plugins/installations/' + id + '/revoke',
      payload: { expectedControlVersion: controlVersion, removeLocalFiles }
    });
    expect(removed.statusCode, removed.body).toBe(200);
    expect(removed.json().observedState).toBe('tombstoned');
    expect((await catalog()).some((entry) => entry.packageId === original.packageId)).toBe(
      !removeLocalFiles
    );

    const artifacts = new SqlArtifactMetaStore(sqliteEngine(db));
    const assets = (original as Revision & { assets: { artifactId: string }[] }).assets;
    expect(assets.length).toBeGreaterThan(0);
    for (const asset of assets) {
      const record = await artifacts.get(actor.tenantId, asset.artifactId);
      expect(record?.status).toBe(removeLocalFiles ? 'deleted' : 'available');
      if (removeLocalFiles) expect(record?.blobKey).toBeNull();
    }

    const reimported = await save(files);
    expect(reimported.packageId === original.packageId).toBe(!removeLocalFiles);
  }
);
