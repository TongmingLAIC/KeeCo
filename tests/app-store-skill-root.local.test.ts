import type { ExecutionPrincipal } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { publishSkillThroughRoot } from './helpers/app-store-skill-route.js';
it('publishes through the actual local host authenticated Skill publication route', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-store-skill-root-'));
  const key = randomBytes(32);
  const config = configSchema.parse({
    server: { host: '127.0.0.1', port: 4310 },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_skill_store'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    admissionRuns: true,
    userTerminalHome: join(root, 'terminal'),
    hostKey: {
      id: 'isolated-skill-store',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(config, options);
    const headers = { host: '127.0.0.1', origin: 'http://127.0.0.1' };
    const boot = await host.app.inject({
      method: 'POST',
      url: '/api/v1/auth/local-host',
      headers: {
        ...headers,
        'x-keeco-local-bootstrap': '1',
        'x-keeco-local-proof': host.issueLocalBootstrapProof()
      }
    });
    expect(boot.statusCode, boot.body).toBe(200);
    const authorized = { ...headers, cookie: String(boot.headers['set-cookie']).split(';')[0]! };
    const enterprise = await host.app.inject({
      method: 'POST',
      url: '/api/v1/skill?enterpriseId=' + newEntityId(),
      headers: authorized,
      payload: { name: 'Must not fall back locally', instruction: 'Review text.' }
    });
    expect(enterprise.statusCode, enterprise.body).toBe(403);
    const bodyTarget = await host.app.inject({
      method: 'POST',
      url: '/api/v1/skill',
      headers: authorized,
      payload: {
        name: 'Must not ignore target',
        instruction: 'Review text.',
        enterpriseId: newEntityId()
      }
    });
    expect(bodyTarget.statusCode, bodyTarget.body).toBe(400);
    const { receipt, url, payload, skill } = await publishSkillThroughRoot(host.app, authorized);
    expect(receipt.item.owner.kind).toBe('local-owner');
    await host.close();
    host = await startPersonalLocal(config, options);
    const replay = await host.app.inject({ method: 'POST', url, headers: authorized, payload });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toEqual(receipt);
    const second = await publishSkillThroughRoot(host.app, authorized, undefined, 'Included Skill');
    const composed = await host.app.inject({
      method: 'POST',
      url,
      headers: authorized,
      payload: {
        idempotencyKey: 'composed-publication',
        composition: {
          contains: [
            { key: 'second', itemId: second.receipt.item.id, versionId: second.receipt.version.id }
          ]
        }
      }
    });
    expect(composed.statusCode, composed.body).toBe(200);
    expect(composed.json().item.id).toBe(receipt.item.id);
    expect(composed.json().version.manifest.schemaVersion).toBe(2);
    const planned = await host.app.inject({
      method: 'POST',
      url: '/api/v1/plugin-resources/plans',
      headers: authorized,
      payload: {
        itemId: receipt.item.id,
        versionId: composed.json().version.id,
        host: 'desktop',
        versionPolicy: 'fixed',
        configuration: []
      }
    });
    expect(planned.statusCode, planned.body).toBe(200);
    const committed = await host.app.inject({
      method: 'POST',
      url: `/api/v1/plugin-resources/plans/${planned.json().id}/commit`,
      headers: authorized,
      payload: { idempotencyKey: 'composed-install' }
    });
    expect(committed.statusCode, committed.body).toBe(200);
    const installationId = committed.json().installation.id;
    await expect
      .poll(async () => {
        await host!.runtime.context.pluginResources.skillHost!.tick();
        const state = await host!.app.inject({
          url: `/api/v1/plugin-resources/installations/${installationId}`,
          headers: authorized
        });
        const detail = state.json();
        return detail.installation?.realizationState === 'ready' ? 'ready' : detail;
      })
      .toBe('ready');
    const owner = (await host.owners.current())!;
    const principal: ExecutionPrincipal = {
      tenantId: owner.tenantId,
      workspaceId: config.runtime.workspaceId,
      subject: { kind: 'user', id: owner.userId },
      source: 'trusted-local',
      delegatedBy: null,
      localOwnerAuthentication: {
        kind: 'local-owner',
        ownerId: owner.ownerId,
        deviceId: owner.deviceId,
        proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date().toISOString() }
      }
    };
    for (const skillId of [skill.id, second.skill.id]) {
      const pin = await host.runtime.context.pluginResources.resolveSkillInstallation(
        principal,
        installationId,
        skillId
      );
      expect(pin.skillId).toBe(skillId);
      expect(pin.storeInstallation?.installationId).toBe(installationId);
      await host.runtime.context.pluginResources.assertSkillInstallation(principal, pin);
    }
    await expect(
      host.runtime.context.pluginResources.resolveSkillInstallation(principal, installationId)
    ).rejects.toThrow();
    for (const [query, available] of [
      ['', false],
      ['?maxSkills=8', true]
    ] as const) {
      const detail = await host.app.inject({
        url: `/api/v1/plugin-resources/installations/${installationId}${query}`,
        headers: authorized
      });
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.json().actions.useInSessionAvailable).toBe(available);
    }
    const legacySelection = await host.app.inject({
      method: 'POST',
      url: `/api/v1/plugin-resources/installations/${installationId}/session-selection`,
      headers: authorized,
      payload: {}
    });
    expect(legacySelection.statusCode, legacySelection.body).toBe(409);
    const selection = await host.app.inject({
      method: 'POST',
      url: `/api/v1/plugin-resources/installations/${installationId}/session-selection`,
      headers: authorized,
      payload: { maxSkills: 8 }
    });
    expect(selection.statusCode, selection.body).toBe(200);
    expect(selection.json().skills.map((entry: { skillId: string }) => entry.skillId)).toEqual([
      skill.id,
      second.skill.id
    ]);
    await host.close();
    host = await startPersonalLocal(config, options);
    await expect
      .poll(async () => {
        await host!.runtime.context.pluginResources.skillHost!.tick();
        return (
          await host!.app.inject({
            method: 'POST',
            url: `/api/v1/plugin-resources/installations/${installationId}/session-selection`,
            headers: authorized,
            payload: { maxSkills: 8 }
          })
        ).statusCode;
      })
      .toBe(200);
    const recovered = await host.app.inject({
      method: 'POST',
      url: `/api/v1/plugin-resources/installations/${installationId}/session-selection`,
      headers: authorized,
      payload: { maxSkills: 8 }
    });
    expect(recovered.statusCode, recovered.body).toBe(200);
    const recoveredDetail = await host.app.inject({
      url: `/api/v1/plugin-resources/installations/${installationId}?maxSkills=8`,
      headers: authorized
    });
    expect(recoveredDetail.statusCode, recoveredDetail.body).toBe(200);
    expect(recoveredDetail.json().actions.useInSessionAvailable).toBe(true);
    expect(recovered.json().skills).toEqual(
      selection.json().skills.map((skill: Record<string, unknown>) => ({
        ...skill,
        storeInstallationRevisionId: recoveredDetail.json().installation.effectiveRevisionId
      }))
    );
    const invalid = await host.app.inject({
      method: 'POST',
      url,
      headers: authorized,
      payload: {
        idempotencyKey: 'reserved-component',
        composition: {
          contains: [
            { key: 'primary', itemId: second.receipt.item.id, versionId: second.receipt.version.id }
          ]
        }
      }
    });
    expect(invalid.statusCode, invalid.body).toBe(400);
    const unsupported = await host.app.inject({
      method: 'POST',
      url,
      headers: authorized,
      payload: {
        idempotencyKey: 'unsupported-composition',
        composition: {
          contains: [
            { key: 'second', itemId: second.receipt.item.id, versionId: second.receipt.version.id }
          ],
          uses: [{ key: 'unimplemented', permission: 'files.write' }]
        }
      }
    });
    expect(unsupported.statusCode, unsupported.body).toBe(400);
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
