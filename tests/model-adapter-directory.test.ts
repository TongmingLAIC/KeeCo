import { readFileSync } from 'node:fs';
import {
  modelServiceDirectory,
  pinModelService
} from '@keeco/contracts/omniroute/model-service-setup';
import { newEntityId } from '@keeco/ids';
import { importManifestPackage } from '@keeco/imports';
import {
  InMemoryModelCatalogStore,
  ModelServiceOwner,
  ProviderCredentialResolver,
  ProviderProbe,
  type ProviderRecord
} from '@keeco/model-gateway';
import { expect, it, onTestFinished, vi } from 'vitest';
import { parse } from 'yaml';

async function fixture(extra = '') {
  const tenantId = newEntityId();
  const baseUrl = 'https://api.atlas.example/custom/';
  const doc = parse(readFileSync('examples/model-provider/keeco.yaml', 'utf8'));
  doc.spec.endpoints.main.aliases = [baseUrl];
  const { supply } = importManifestPackage([
    { path: 'keeco.yaml', content: Buffer.from(JSON.stringify(doc)) },
    {
      path: 'adapter.js',
      content: Buffer.from(readFileSync('examples/model-provider/adapter.js', 'utf8') + extra)
    }
  ]);
  const owner = new ModelServiceOwner();
  const ctx = {
    actor: { tenantId, userId: newEntityId() },
    acquisitionKey: newEntityId(),
    component: supply.components[0]!
  };
  await owner.acquire(ctx);
  onTestFinished(() => modelServiceDirectory.configure(tenantId, { installed: [], disabled: [] }));
  const decrypt = vi.fn(() => 'fixture-key');
  const credentials = new ProviderCredentialResolver({ encrypt: () => 'envelope', decrypt });
  const provider: ProviderRecord = {
    id: newEntityId(),
    tenantId,
    baseUrl,
    modelService: pinModelService(baseUrl, tenantId),
    providerKey: 'atlas',
    name: 'Atlas',
    credentialRef: 'envelope',
    status: 'active',
    ownerUserId: ctx.actor.userId,
    rpmLimit: null,
    tpmLimit: null,
    spendLimitMicros: null,
    createdAt: new Date(),
    updatedAt: new Date()
  };
  const send = vi.fn<typeof fetch>();
  const probe = new ProviderProbe({
    store: new InMemoryModelCatalogStore(),
    credentials,
    fetchImpl: vi.fn<typeof fetch>(),
    fetchForProvider: () => send
  });
  return { provider, probe, decrypt, send, release: () => owner.release(ctx) };
}

it('maps only the directory body and preserves the saved alias, auth and model metadata', async () => {
  const f = await fixture(`
    const original = globalThis.directory;
    globalThis.directory = input => {
      if (Object.keys(input).join(',') !== 'body') throw new Error('unexpected input');
      return original(input);
    };
  `);
  const onPage = vi.fn();
  f.send.mockResolvedValueOnce(
    Response.json({
      models: [
        { name: 'atlas-1', vision: true, contextLength: 8192 },
        { name: 'atlas-2' },
        { name: 'atlas-2' }
      ]
    })
  );
  await expect(f.probe.discoverModels(f.provider, undefined, onPage)).resolves.toEqual([
    {
      upstreamModelId: 'atlas-1',
      ownedBy: null,
      contextLength: 8192,
      vision: true,
      providerCapabilities: ['image-input']
    },
    { upstreamModelId: 'atlas-2', ownedBy: null }
  ]);
  expect(onPage).toHaveBeenCalledWith(3);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.send).toHaveBeenCalledWith('https://api.atlas.example/custom/catalog', {
    method: 'GET',
    redirect: 'error',
    signal: expect.any(AbortSignal),
    headers: { 'x-api-key': 'fixture-key' }
  });
});

it('requires a pinned live registration before credentials are opened and after the request', async () => {
  const f = await fixture();
  const stale = { ...f.provider.modelService!, digest: 'sha256:stale' };
  const { modelService: _pin, ...legacy } = f.provider;
  for (const provider of [
    legacy,
    { ...f.provider, modelService: stale },
    { ...f.provider, modelService: null }
  ])
    await expect(f.probe.discoverModels(provider)).rejects.toMatchObject({
      code: 'modelhub_conflict'
    });
  await expect(f.probe.discoverModels(f.provider, 'openai.responses')).rejects.toMatchObject({
    code: 'modelhub_protocol_unsupported'
  });
  expect(f.decrypt).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
  f.send.mockImplementationOnce(async () => {
    await f.release();
    return Response.json({ models: [] });
  });
  await expect(f.probe.discoverModels(f.provider)).rejects.toMatchObject({
    code: 'modelhub_conflict'
  });
  await expect(f.probe.discoverModels(f.provider)).rejects.toMatchObject({
    code: 'modelhub_conflict'
  });
  expect(f.send).toHaveBeenCalledTimes(1);
});

it('discards non-success bodies, script failures and malformed directory entries', async () => {
  const f = await fixture(`
    globalThis.directory = ({body}) => {
      if (body.detail) throw new Error(body.detail);
      return { data: [null] };
    };
  `);
  for (const response of [
    Response.json({ detail: 'private detail' }, { status: 403 }),
    Response.json({ detail: 'private detail' }),
    Response.json({})
  ]) {
    f.send.mockResolvedValueOnce(response);
    await expect(f.probe.discoverModels(f.provider)).rejects.toMatchObject({
      code: 'modelhub_unavailable',
      message: expect.not.stringMatching(/private detail|fixture-key/)
    });
  }
});
