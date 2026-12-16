import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, FsBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import {
  trustedServiceSignaturePayload,
  trustedServiceArtifactRetainer,
  type StandardResourceContext
} from '@keeco/plugin-platform';
import { newEntityId } from '@keeco/ids';
import { sessionRunner } from './fixtures/data-plugin/session.js';
import { openLocalPluginHost } from '../apps/api/src/local-plugin-platform.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { registerPluginMarketRoutes } from '../apps/api/src/plugin-market.js';
import { registerStandardPluginRoutes } from '../apps/api/src/standard-plugin-import.js';
const keys = generateKeyPairSync('ed25519');
const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
let artifacts: ArtifactService;
let root: string,
  db: SqliteDatabase,
  app: ReturnType<typeof Fastify>,
  host: Awaited<ReturnType<typeof openLocalPluginHost>>,
  authorized = true;
const hash = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
async function open(sealedContext?: () => Promise<StandardResourceContext | null>) {
  db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  const owner = await ensureTestLocalOwner(db);
  Object.assign(actor, { tenantId: owner.tenantId, subjectId: owner.userId });
  app = Fastify();
  const meta = await openSqliteArtifactMetaStore(db);
  host = await openLocalPluginHost({
    product: {
      standardPlugins: (options) => registerStandardPluginRoutes(app, options),
      pluginMarket: (options) => registerPluginMarketRoutes(app, options)
    },
    app,
    database: db,
    artifacts: (references) =>
      (artifacts = new ArtifactService(
        meta,
        new FsBlobStore(join(root, 'assets')),
        undefined,
        undefined,
        references
      )),
    authority: (store) => ({
      authorize: async (who, _action, target) =>
        authorized &&
        who.subjectId === actor.subjectId &&
        who.tenantId === actor.tenantId &&
        (!target.installationId ||
          !!(await store.installationScope(who.tenantId, target.installationId)))
    }),
    resolveActor: async () => actor,
    publisher: (key) => (key === 'fixture-publisher' ? keys.publicKey : null),
    authorizeRun: async (who) => authorized && who.subjectId === actor.subjectId,
    sealedContext,
    ports: () => ({})
  });
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-data-install-'));
  authorized = true;
  await open();
});
afterEach(async () => {
  await app?.close();
  await db?.close();
  await rm(root, { recursive: true, force: true });
});
function bundle(version: string, tampered = false, source?: string) {
  const code =
    source ??
    `return { async invoke(input) { return {version: '${version}', value: input.value ?? input.question ?? null}; }, async dispose() {} };`;
  const unsigned = {
    name: 'unified-data',
    version,
    abi: 'keeco.trusted-service.v1' as const,
    entry: 'service.js' as const,
    sourceDigest: hash(code),
    publisher: 'fixture-publisher'
  };
  const signature = sign(null, trustedServiceSignaturePayload(unsigned), keys.privateKey).toString(
    'base64'
  );
  const manifest = {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name: unsigned.name,
    version,
    extensions: { 'keeco.trusted-service': { ...unsigned, signature } }
  };
  return [
    {
      path: 'plugin.json',
      contentBase64: Buffer.from(JSON.stringify(manifest)).toString('base64')
    },
    {
      path: 'service.js',
      contentBase64: Buffer.from(code + (tampered ? ' ' : '')).toString('base64')
    }
  ];
}
async function post(url: string, payload: unknown) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/standard-plugins/' + url,
    payload
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}
it('imports real signed bytes through HTTP, persists install, upgrades while old run keeps code and revokes both', async () => {
  const { revision: v1 } = await post('imports', { idempotencyKey: 'v1', files: bundle('1.0.0') });
  let installation = await post('installations', {
    packageId: v1.packageId,
    idempotencyKey: 'install',
    scopeKind: 'user',
    scopeId: actor.subjectId
  });
  installation = await post(`installations/${installation.id}/enable`, {
    expectedControlVersion: installation.controlVersion
  });
  const oldRun = newEntityId(),
    newRun = newEntityId();
  const pin = await host.owner.bind(actor, installation.id, oldRun, { format: 'compact' });
  const runner = await sessionRunner(() => host.owner);
  try {
    const oldSession = await runner.start(pin);
    expect(oldSession.schemas().map((s) => s.name)).toContain('data.query');
    expect(JSON.stringify(await oldSession.execute())).toContain('1.0.0');
    expect(
      await trustedServiceArtifactRetainer(db).retained({
        artifactId: pin.context.assets.find((a) => a.path === 'service.js')!.artifactId,
        digest: null,
        blobKey: null
      })
    ).toBe(true);
    expect(
      await host.owner.invoke(actor, oldRun, { value: 5 }, AbortSignal.timeout(1000))
    ).toMatchObject({ version: '1.0.0', value: 5 });
    const { revision: v2 } = await post('imports', {
      idempotencyKey: 'v2',
      files: bundle('2.0.0'),
      expectedHeadDigest: v1.digest
    });
    installation = await post(`installations/${installation.id}/upgrade`, {
      expectedControlVersion: installation.controlVersion,
      targetPackageId: v2.packageId
    });
    installation = await post(`installations/${installation.id}/enable`, {
      expectedControlVersion: installation.controlVersion
    });
    const newPin = await host.owner.bind(actor, installation.id, newRun);
    const newSession = await runner.start(newPin);
    expect(JSON.stringify(await oldSession.execute())).toContain('1.0.0');
    expect(JSON.stringify(await newSession.execute())).toContain('2.0.0');
    expect(await host.owner.invoke(actor, oldRun, {}, AbortSignal.timeout(1000))).toMatchObject({
      version: '1.0.0'
    });
    expect(await host.owner.invoke(actor, newRun, {}, AbortSignal.timeout(1000))).toMatchObject({
      version: '2.0.0'
    });
    await app.close();
    await db.close();
    await open();
    expect((await host.owner.bind(actor, installation.id, oldRun, { format: 'compact' })).id).toBe(
      pin.id
    );
    expect(await host.owner.invoke(actor, oldRun, {}, AbortSignal.timeout(1000))).toMatchObject({
      version: '1.0.0'
    });
    expect(await host.owner.invoke(actor, newRun, {}, AbortSignal.timeout(1000))).toMatchObject({
      version: '2.0.0'
    });
    await expect(host.owner.bind(actor, installation.id, oldRun, {})).rejects.toThrow(
      'already_bound'
    );
    await post(`installations/${installation.id}/revoke`, {
      expectedControlVersion: installation.controlVersion
    });
    for (const run of [oldRun, newRun])
      await expect(
        host.owner.invoke(actor, run, {}, AbortSignal.timeout(1000))
      ).rejects.toMatchObject({ code: 'unauthorized' });
    expect((await oldSession.execute()).isError).toBe(true);
    expect((await newSession.execute()).isError).toBe(true);
  } finally {
    await runner.close();
  }
});
it('rejects tampered supply, untrusted publisher and unsupported ABI before code execution', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/standard-plugins/imports',
    payload: { idempotencyKey: 'tamper', files: bundle('1.0.0', true) }
  });
  expect(response.statusCode).not.toBe(200);
  const files = bundle('1.0.0');
  const manifest = JSON.parse(Buffer.from(files[0]!.contentBase64, 'base64').toString());
  manifest.extensions['keeco.trusted-service'].publisher = 'not-trusted';
  files[0]!.contentBase64 = Buffer.from(JSON.stringify(manifest)).toString('base64');
  const { revision } = await post('imports', { idempotencyKey: 'untrusted', files });
  const installation = await post('installations', {
    packageId: revision.packageId,
    idempotencyKey: 'i',
    scopeKind: 'user',
    scopeId: actor.subjectId
  });
  const activated = await app.inject({
    method: 'POST',
    url: `/api/v1/standard-plugins/installations/${installation.id}/enable`,
    payload: { expectedControlVersion: installation.controlVersion }
  });
  expect(activated.statusCode, activated.body).toBe(200);
  expect(activated.json()).toMatchObject({
    observedState: 'failed',
    lastError: 'component_failed'
  });
  await expect(host.owner.bind(actor, installation.id, newEntityId(), {})).rejects.toThrow();
  manifest.extensions['keeco.trusted-service'].abi = 'future';
  files[0]!.contentBase64 = Buffer.from(JSON.stringify(manifest)).toString('base64');
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/v1/standard-plugins/imports',
        payload: { idempotencyKey: 'abi', files }
      })
    ).statusCode
  ).toBe(400);
});
it('serializes SQLite adapters and rolls back failed state callbacks', async () => {
  let calls = 0;
  await Promise.all(
    Array.from({ length: 4 }, () =>
      host.store.withStandardTransitionLock(actor.tenantId, 'same', async () => {
        const old = calls;
        await Promise.resolve();
        calls = old + 1;
      })
    )
  );
  expect(calls).toBe(4);
  await expect(
    host.store.transactStandard(actor.tenantId, (state) => {
      state.audits.push({} as never);
      throw new Error('rollback');
    })
  ).rejects.toThrow('rollback');
  expect(await host.store.transactStandard(actor.tenantId, (state) => state.audits.length)).toBe(0);
  expect(await host.store.pendingStandardTransitions(10)).toEqual([]);
});

it('recovers a persisted failed activation after acquisition acknowledgement and cleanup fail', async () => {
  const { revision } = await post('imports', { idempotencyKey: 'v1', files: bundle('1.0.0') });
  const installation = await post('installations', {
    packageId: revision.packageId,
    idempotencyKey: 'install',
    scopeKind: 'user',
    scopeId: actor.subjectId
  });
  const acquire = host.owner.acquire.bind(host.owner);
  vi.spyOn(host.owner, 'acquire').mockImplementationOnce(async (context) => {
    await acquire(context);
    throw new Error('lost-ack');
  });
  vi.spyOn(host.owner, 'release').mockRejectedValueOnce(new Error('cleanup-unconfirmed'));
  await expect(
    host.service.enable(actor, installation.id, installation.controlVersion)
  ).rejects.toThrow();
  expect(await host.store.pendingStandardTransitions(10)).toEqual([
    { tenantId: actor.tenantId, installationId: installation.id }
  ]);
  await app.close();
  await db.close();
  await open();
  // Opening the current host confirms the unconfirmed cleanup before returning, then returns
  // the activation the system stopped.
  const result = await host.service.reconcileTransitions();
  expect(result.failed).toEqual([]);
  expect(result.completed).toBe(0);
  const recovered = await host.service.inspect(actor, installation.id);
  expect(recovered.installation).toMatchObject({
    desiredState: 'enabled',
    observedState: 'active'
  });
  // The acquisition whose acknowledgement was lost stays released; the returned one is live.
  expect(
    (await db.query('SELECT released FROM trusted_service_acquisitions ORDER BY released')).rows
  ).toEqual([{ released: 0 }, { released: 1 }]);
  expect(await host.store.pendingStandardTransitions(10)).toEqual([]);
});
it('rejects another SQLite owner while the personal-local database is held', async () => {
  await expect(SqliteDatabase.open(join(root, 'isolated.sqlite'))).rejects.toThrow();
});

it('protects pinned bytes from GC while a source tombstone still denies execution', async () => {
  const { revision } = await post('imports', { idempotencyKey: 'v1', files: bundle('1.0.0') });
  let installation = await post('installations', {
    packageId: revision.packageId,
    idempotencyKey: 'i',
    scopeKind: 'user',
    scopeId: actor.subjectId
  });
  installation = await post(`installations/${installation.id}/enable`, {
    expectedControlVersion: installation.controlVersion
  });
  const runId = newEntityId(),
    pin = await host.owner.bind(actor, installation.id, runId),
    asset = pin.context.assets.find((a) => a.path === 'service.js')!;
  const deleted = await artifacts.remove(actor.tenantId, asset.artifactId);
  expect(deleted.status).toBe('deleted');
  expect(deleted.blobKey).not.toBeNull();
  await expect(host.owner.invoke(actor, runId, {}, AbortSignal.timeout(1000))).rejects.toThrow();
  await host.owner.finish(actor, runId);
  await post(`installations/${installation.id}/revoke`, {
    expectedControlVersion: installation.controlVersion
  });
  expect(
    await trustedServiceArtifactRetainer(db).retained({
      artifactId: asset.artifactId,
      digest: null,
      blobKey: null
    })
  ).toBe(false);
});

it('reports unconfirmed code disposal and retries cleanup without admitting further calls', async () => {
  const code =
    "let first=true; return { async invoke() { return {}; }, async dispose() { if(first) { first=false; throw Error('unconfirmed'); } } };";
  const { revision } = await post('imports', {
    idempotencyKey: 'v1',
    files: bundle('1.0.0', false, code)
  });
  let installation = await post('installations', {
    packageId: revision.packageId,
    idempotencyKey: 'i',
    scopeKind: 'user',
    scopeId: actor.subjectId
  });
  installation = await post(`installations/${installation.id}/enable`, {
    expectedControlVersion: installation.controlVersion
  });
  const runId = newEntityId();
  await host.owner.bind(actor, installation.id, runId);
  await host.owner.invoke(actor, runId, {}, AbortSignal.timeout(1000));
  await expect(host.owner.close()).rejects.toThrow('release_unconfirmed');
  await expect(
    host.owner.invoke(actor, runId, {}, AbortSignal.timeout(1000))
  ).rejects.toMatchObject({ code: 'unauthorized' });
  await host.owner.close();
});

it('pins the admission-time release when the first invocation starts after an upgrade and rejects a missing seal', async () => {
  const { revision: v1 } = await post('imports', { idempotencyKey: 'v1', files: bundle('1.0.0') });
  let installation = await post('installations', {
    packageId: v1.packageId,
    idempotencyKey: 'install',
    scopeKind: 'user',
    scopeId: actor.subjectId
  });
  installation = await post(`installations/${installation.id}/enable`, {
    expectedControlVersion: installation.controlVersion
  });
  const component = v1.components.find((c: { kind: string }) => c.kind === 'trusted-service');
  const seal = await host.service.authorizeComponent(
    actor,
    installation.id,
    component.id,
    installation.controlVersion,
    v1.digest
  );
  const { revision: v2 } = await post('imports', {
    idempotencyKey: 'v2',
    files: bundle('2.0.0'),
    expectedHeadDigest: v1.digest
  });
  installation = await post(`installations/${installation.id}/upgrade`, {
    expectedControlVersion: installation.controlVersion,
    targetPackageId: v2.packageId
  });
  installation = await post(`installations/${installation.id}/enable`, {
    expectedControlVersion: installation.controlVersion
  });
  await app.close();
  await db.close();
  let provided: StandardResourceContext | null = seal;
  await open(async () => provided);
  const runId = newEntityId();
  const pin = await host.owner.bind(actor, installation.id, runId);
  expect(pin.context.revisionDigest).toBe(v1.digest);
  expect(await host.owner.invoke(actor, runId, {}, AbortSignal.timeout(1000))).toMatchObject({
    version: '1.0.0'
  });
  provided = null;
  await expect(host.owner.bind(actor, installation.id, newEntityId())).rejects.toMatchObject({
    code: 'unauthorized'
  });
});
