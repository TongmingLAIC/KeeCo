import { itWithExternalScanner as it } from './helpers/real-external-scanner.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect } from 'vitest';
import { configSchema } from '@keeco/config';
import { SkillService, openSqliteSkillStore } from '@keeco/skills';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { externalPackage, externalStatus } from './helpers/app-store-external.js';

it('scans, installs, selects and restores an external skill through the actual isolated local HTTP root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-external-skill-root-'));
  const key = randomBytes(32);
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_external_skill'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    appStoreScanner: {
      toolDirectory: resolve('.local/app-store-scanner/tools'),
      tempDirectory: root
    },
    logging: { level: 'silent' }
  });
  const options = {
    admissionRuns: true,
    userTerminalHome: join(root, 'home'),
    hostKey: {
      id: 'isolated-external-skill',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(config, options);
    const origin = { host: '127.0.0.1', origin: 'http://127.0.0.1' };
    const boot = await host.app.inject({
      method: 'POST',
      url: '/api/v1/auth/local-host',
      headers: {
        ...origin,
        'x-keeco-local-bootstrap': '1',
        'x-keeco-local-proof': host.issueLocalBootstrapProof()
      }
    });
    expect(boot.statusCode, boot.body).toBe(200);
    const headers = { ...origin, cookie: String(boot.headers['set-cookie']).split(';')[0]! };
    const post = (url: string, payload: Record<string, unknown>) =>
      host!.app.inject({ method: 'POST', url, headers, payload });
    const queued = await post('/api/v1/plugin-resources/external-publications', externalPackage());
    expect(queued.statusCode, queued.body).toBe(202);
    const publication = await externalStatus(host.app, headers, queued.json().id);
    expect(publication.status, JSON.stringify(publication)).toBe('published');
    const { itemId, versionId } = publication.components[0];
    const detail = await host.app.inject({
      url: `/api/v1/plugin-resources/items/${itemId}`,
      headers
    });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().installationHosts).toEqual(['desktop']);
    const owner = (await host.owners.current())!;
    const skills = new SkillService(
      await openSqliteSkillStore(host.runtime.context.sqliteDatabase)
    );
    expect(
      (await skills.listSkills(owner.tenantId)).filter((s) => s.key === `external.${itemId}`)
    ).toEqual([]);
    const planned = await post('/api/v1/plugin-resources/plans', {
      itemId,
      versionId,
      host: 'desktop',
      versionPolicy: 'fixed',
      configuration: []
    });
    expect(planned.statusCode, planned.body).toBe(200);
    const committed = await post(`/api/v1/plugin-resources/plans/${planned.json().id}/commit`, {
      idempotencyKey: 'install-external'
    });
    expect(committed.statusCode, committed.body).toBe(200);
    const path = `/api/v1/plugin-resources/installations/${committed.json().installation.id}`;
    const selection = () => post(`${path}/session-selection`, {});
    await expect.poll(async () => (await selection()).statusCode, { timeout: 10000 }).toBe(200);
    const selected = (await selection()).json();
    expect(selected.skills).toHaveLength(1);
    const revision = await skills.getRevision(owner.tenantId, selected.skills[0].revisionId);
    expect(revision.externalSource).toMatchObject({
      itemId,
      versionId,
      owner: { kind: 'local-owner', id: owner.ownerId }
    });
    const usage = await host.app.inject({ url: `${path}/usage`, headers });
    expect(usage.statusCode, usage.body).toBe(200);
    expect(usage.json()).toEqual({ available: true, records: [], nextCursor: null });
    await host.close();
    host = await startPersonalLocal(config, options);
    await expect.poll(async () => (await selection()).statusCode, { timeout: 10000 }).toBe(200);
    const recovered = await host.app.inject({ url: path, headers });
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect((await selection()).json()).toEqual({
      skills: selected.skills.map((skill: Record<string, unknown>) => ({
        ...skill,
        storeInstallationRevisionId: recovered.json().installation.effectiveRevisionId
      }))
    });
    const revoked = await post(
      `/api/v1/plugin-resources/external-publications/${publication.id}/revoke`,
      {}
    );
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect((await selection()).statusCode).not.toBe(200);
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
