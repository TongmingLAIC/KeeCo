import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { openSqliteStandardPluginStore, StandardPluginService } from '@keeco/plugin-platform';
import {
  gatewaySecurityPolicySchema,
  ModelServiceOwner,
  readInstalledModelServicesFrom,
  syncModelServicePolicy
} from '@keeco/model-gateway';
import {
  matchModelServiceEndpoint,
  modelServiceDirectory
} from '@keeco/contracts/omniroute/model-service-setup';
import { registerStandardPluginRoutes } from '../apps/api/src/standard-plugin-import.js';

const manifest = `apiVersion: keeco.dev/v1alpha1
kind: Model
metadata:
  namespace: acme
  name: inference
  version: 1.0.0
  title: Acme
  icon: icon.svg
  i18n: {zh-CN: {title: 艾克米}}
spec:
  credentials:
    key: {label: Acme Key, secret: true}
  endpoints:
    main:
      title: Acme
      baseUrl: 'https://inference.acme.example/v1'
      credentialOptions: [key]
      connection: {credentialUrl: 'https://console.acme.example/keys', modelIdHelp: 填写部署名称。}
  services:
    language:
      routes:
        acme-chat:
          endpoint: main
          protocol: openai.chat
          operations: {model.language.generate: 1.0.0}
          discovery: {mode: manual}
`;

const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>';
const policies = { getSecurityPolicy: async () => gatewaySecurityPolicySchema.parse({}) };

it('installs a Model service for the organization and registers it only while enabled after review', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'keeco-model-service-install-'));
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const db = await SqliteDatabase.open(join(temporary, 'test.sqlite'));
  const owner = { kind: 'local-owner' as const, id: newEntityId() };
  const store = await openSqliteStandardPluginStore(db, async () => owner);
  const service = new StandardPluginService(store, {
    artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
    authority: { authorize: async () => true },
    owners: { 'model-service': new ModelServiceOwner() }
  });
  const app = Fastify();
  registerStandardPluginRoutes(app, { service, resolveActor: () => actor });
  const post = (path: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/v1/standard-plugins' + path, payload });
  const address = 'https://inference.acme.example/v1';
  try {
    const imported = await post('/imports', {
      format: 'keeco-manifest',
      idempotencyKey: newEntityId(),
      files: [
        { path: 'keeco.yaml', contentBase64: Buffer.from(manifest).toString('base64') },
        { path: 'icon.svg', contentBase64: Buffer.from(icon).toString('base64') }
      ]
    });
    expect(imported.statusCode, imported.body).toBe(200);
    const revision = imported.json().revision;
    expect(revision.components).toMatchObject([{ kind: 'model-service' }]);

    const personal = await post('/installations', {
      packageId: revision.packageId,
      scopeKind: 'user',
      scopeId: actor.subjectId,
      idempotencyKey: newEntityId()
    });
    expect(personal.statusCode).not.toBe(200);
    const installed = await post('/installations', {
      packageId: revision.packageId,
      scopeKind: 'tenant',
      idempotencyKey: newEntityId()
    });
    expect(installed.statusCode, installed.body).toBe(200);
    const installation = installed.json();

    const unreviewed = await post(`/installations/${installation.id}/enable`, {
      expectedControlVersion: installation.controlVersion
    });
    expect(unreviewed.statusCode).toBe(409);
    expect(matchModelServiceEndpoint(address, actor.tenantId)).toBeUndefined();

    const enabled = await post(`/installations/${installation.id}/enable`, {
      expectedControlVersion: installation.controlVersion,
      approvedDigest: revision.digest
    });
    expect(enabled.statusCode, enabled.body).toBe(200);
    expect(matchModelServiceEndpoint(address, actor.tenantId)?.service).toMatchObject({
      id: 'Model/acme/inference',
      source: 'installed'
    });
    expect(matchModelServiceEndpoint(address)).toBeUndefined();
    expect(matchModelServiceEndpoint(address, actor.tenantId)?.service).toMatchObject({
      titles: { 'zh-CN': '艾克米' },
      presentation: { icon: 'data:image/svg+xml;base64,' + Buffer.from(icon).toString('base64') }
    });
    expect(matchModelServiceEndpoint(address, actor.tenantId)?.endpoint.connection).toEqual({
      credentialUrl: 'https://console.acme.example/keys',
      modelIdHelp: '填写部署名称。'
    });

    // Another process of the same host learns of the installation from the platform.
    modelServiceDirectory.configure(actor.tenantId, { installed: [] });
    readInstalledModelServicesFrom(service);
    await syncModelServicePolicy(policies, actor.tenantId);
    expect(matchModelServiceEndpoint(address, actor.tenantId)?.service.id).toBe(
      'Model/acme/inference'
    );
    const held = modelServiceDirectory.installed(actor.tenantId);

    const disabled = await post(`/installations/${installation.id}/disable`, {
      expectedControlVersion: enabled.json().controlVersion
    });
    expect(disabled.statusCode, disabled.body).toBe(200);
    expect(matchModelServiceEndpoint(address, actor.tenantId)).toBeUndefined();

    // A process still holding the registration drops it once it reads the platform again.
    modelServiceDirectory.configure(actor.tenantId, { installed: held });
    readInstalledModelServicesFrom(service);
    await syncModelServicePolicy(policies, actor.tenantId);
    expect(matchModelServiceEndpoint(address, actor.tenantId)).toBeUndefined();
  } finally {
    modelServiceDirectory.configure(actor.tenantId, { installed: [], disabled: [] });
    await app.close();
    db.close();
    await rm(temporary, { recursive: true, force: true });
  }
});
