import { openSqliteAgentPlatformStore } from '@keeco/agent-platform';
import { newEntityId } from '@keeco/ids';
import type { ExecutionPrincipal } from '@keeco/agent-runtime';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { publishSkillThroughRoot } from './helpers/app-store-skill-route.js';
import { publishAgentThroughRoot } from './helpers/app-store-agent-route.js';
it('publishes through the actual local host authenticated Agent release route', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-store-agent-root-'));
  const key = randomBytes(32);
  const config = configSchema.parse({
    server: { host: '127.0.0.1', port: 4310 },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_agent_store'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    admissionRuns: true,
    userTerminalHome: join(root, 'terminal'),
    hostKey: {
      id: 'isolated-agent-store',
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
    const { receipt, url, payload } = await publishAgentThroughRoot(host.app, authorized);
    expect(receipt.store.item.owner.kind).toBe('local-owner');
    await host.close();
    host = await startPersonalLocal(config, options);
    const replay = await host.app.inject({ method: 'POST', url, headers: authorized, payload });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toEqual(receipt);
    const skill = await publishSkillThroughRoot(host.app, authorized);
    const captured = await host.app.inject({
      method: 'POST',
      url: `/api/v1/skill/revisions/${skill.skill.latestRevisionId}/publication-revisions`,
      headers: authorized,
      payload: {}
    });
    expect(captured.statusCode, captured.body).toBe(201);
    const withSkill = await publishAgentThroughRoot(host.app, authorized, undefined, {
      publicationDigest: captured.json().revisionDigest,
      itemId: skill.receipt.item.id,
      versionId: skill.receipt.version.id
    });
    expect(withSkill.receipt.store.version.manifest).toMatchObject({
      schemaVersion: 2,
      composition: {
        requires: [{ itemId: skill.receipt.item.id, versionId: skill.receipt.version.id }]
      }
    });
    const searchCatalog = async (source: 'market' | 'host', headers = authorized) => {
      const response = await host!.app.inject({
        method: 'POST',
        url: '/api/v1/session-catalog/search',
        headers,
        payload: { kind: 'agent', source, query: withSkill.receipt.store.item.name }
      });
      return response;
    };
    const listed = await searchCatalog('market');
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().items).toContainEqual(
      expect.objectContaining({ id: withSkill.receipt.store.item.id, status: 'not-installed' })
    );
    expect((await searchCatalog('host', { ...authorized, cookie: '' })).statusCode).toBe(401);
    const planned = await host.app.inject({
      method: 'POST',
      url: '/api/v1/plugin-resources/plans',
      headers: authorized,
      payload: {
        itemId: withSkill.receipt.store.item.id,
        versionId: withSkill.receipt.store.version.id,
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
      payload: { idempotencyKey: 'actual-agent-install' }
    });
    expect(committed.statusCode, committed.body).toBe(200);
    const installationId = committed.json().installation.id;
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
    const ready = async () => {
      await host!.runtime.context.pluginResources.agentHost!.tick();
      const result = await host!.app.inject({
        url: `/api/v1/plugin-resources/installations/${installationId}`,
        headers: authorized
      });
      expect(result.statusCode, result.body).toBe(200);
      return result.json().installation.realizationState;
    };
    await expect.poll(ready).toBe('ready');
    const expectedAgentId = new URL(withSkill.url, 'http://local.invalid').searchParams.get(
      'agentId'
    )!;
    const effectiveRevision = async (id: string) => {
      const detail = await host!.app.inject({
        url: `/api/v1/plugin-resources/installations/${id}`,
        headers: authorized
      });
      expect(detail.statusCode, detail.body).toBe(200);
      return detail.json().installation.effectiveRevisionId;
    };
    // The resident Kee agent is installed with the owner, not through the store.
    const storeAgentInstallations = async () => {
      const database = host!.runtime.context.sqliteDatabase;
      const resident = new Set(
        (await database.query('SELECT installation_id FROM resident_agents')).rows.map((row) =>
          String(row['installation_id'])
        )
      );
      return (
        await (await openSqliteAgentPlatformStore(database)).listInstallations(owner.tenantId)
      ).filter((installation) => !resident.has(installation.id));
    };
    const selection = (id: string, allowAgent?: boolean) =>
      host!.app.inject({
        method: 'POST',
        url: `/api/v1/plugin-resources/installations/${id}/session-selection`,
        headers: authorized,
        payload: allowAgent === undefined ? {} : { allowAgent }
      });
    for (const allowAgent of [undefined, false]) {
      const refused = await selection(installationId, allowAgent);
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toMatchObject({ error: { code: 'app_store_selection_unsupported' } });
    }
    const selected = await selection(installationId, true);
    expect(selected.statusCode, selected.body).toBe(200);
    expect(selected.json()).toEqual({
      agentId: expectedAgentId,
      agentInstallationId: installationId,
      agentInstallationRevisionId: await effectiveRevision(installationId),
      skills: []
    });
    const found = await searchCatalog('host');
    expect(found.statusCode, found.body).toBe(200);
    expect(found.json().items).toContainEqual(
      expect.objectContaining({
        id: installationId,
        status: 'ready',
        revision: selected.json().agentInstallationRevisionId
      })
    );
    for (const [query, available] of [
      ['', false],
      ['?allowAgent=false', false],
      ['?allowAgent=true', true]
    ] as const) {
      const detail = await host.app.inject({
        url: `/api/v1/plugin-resources/installations/${installationId}${query}`,
        headers: authorized
      });
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.json().actions.useInSessionAvailable).toBe(available);
    }
    const secondPlan = await host.app.inject({
      method: 'POST',
      url: '/api/v1/plugin-resources/plans',
      headers: authorized,
      payload: {
        itemId: withSkill.receipt.store.item.id,
        versionId: withSkill.receipt.store.version.id,
        host: 'desktop',
        versionPolicy: 'fixed',
        configuration: [],
        installationId: null
      }
    });
    expect(secondPlan.statusCode, secondPlan.body).toBe(200);
    const secondCommit = await host.app.inject({
      method: 'POST',
      url: `/api/v1/plugin-resources/plans/${secondPlan.json().id}/commit`,
      headers: authorized,
      payload: { idempotencyKey: 'second-agent-instance' }
    });
    expect(secondCommit.statusCode, secondCommit.body).toBe(200);
    const secondId = secondCommit.json().installation.id;
    expect(secondId).not.toBe(installationId);
    await expect
      .poll(async () => {
        await host!.runtime.context.pluginResources.agentHost!.tick();
        return (await selection(secondId, true)).statusCode;
      })
      .toBe(200);
    expect((await selection(secondId, true)).json()).toEqual({
      agentId: expectedAgentId,
      agentInstallationId: secondId,
      agentInstallationRevisionId: await effectiveRevision(secondId),
      skills: []
    });
    expect(
      (
        await host.runtime.context.sqliteDatabase.query(
          'SELECT id FROM sessions WHERE id NOT IN (SELECT home_session_id FROM resident_agents)'
        )
      ).rows
    ).toEqual([]);
    expect(
      (await host.runtime.context.sqliteDatabase.query('SELECT id FROM agent_runs')).rows
    ).toEqual([]);
    const installed = host.runtime.context.pluginResources.agentHost!;
    const skillPin = await host.runtime.context.pluginResources.resolveSkillInstallation(
      principal,
      installationId
    );
    expect(skillPin).toMatchObject({
      skillId: skill.skill.id,
      storeInstallation: { installationId, itemId: skill.receipt.item.id }
    });
    await host.runtime.context.pluginResources.assertSkillInstallation(principal, skillPin);
    // Catalog metadata only: no adapter, network inference or model response is created.
    const provider = await host.app.inject({
      method: 'POST',
      url: '/api/v1/model-providers?scope=own',
      headers: authorized,
      payload: {
        providerKey: 'agent-binding-metadata',
        name: 'Binding metadata',
        baseUrl: 'https://binding.invalid/v1',
        apiKey: randomBytes(32).toString('hex')
      }
    });
    expect(provider.statusCode, provider.body).toBe(201);
    const model = await host.app.inject({
      method: 'POST',
      url: '/api/v1/models?scope=own',
      headers: authorized,
      payload: {
        providerId: provider.json().data.id,
        modelId: 'agent-binding-metadata',
        upstreamModelId: 'metadata',
        name: 'Binding metadata',
        protocolCapabilities: { 'openai.chat': { tools: true } }
      }
    });
    expect(model.statusCode, model.body).toBe(201);
    const runService = (await host.runs!.agent())!;
    const agentId = new URL(withSkill.url, 'http://local.invalid').searchParams.get('agentId')!;
    const prepared = await runService.prepareSessionExecution(
      {
        idempotencyKey: newEntityId(),
        prompt: 'Validate binding only',
        modelPreference: 'agent-binding-metadata'
      },
      { principal, agent: { agentId, installationId }, includeConnectionTools: false }
    );
    expect(prepared, JSON.stringify(prepared)).toMatchObject({
      outcome: 'resolved',
      binding: {
        agent: {
          agentId,
          installationId,
          storeInstallation: { itemId: withSkill.receipt.store.item.id }
        },
        skills: [{ skillId: skill.skill.id, storeInstallation: { installationId } }]
      }
    });
    expect(
      (await host.runtime.context.sqliteDatabase.query('SELECT id FROM agent_runs')).rows
    ).toEqual([]);
    // The original root pins/guard must reject a stale installation in the actual Run INSERT transaction.
    // No Run may commit, so no model dispatch is possible.
    const database = host.runtime.context.sqliteDatabase;
    await database.query(
      "CREATE TRIGGER revoke_agent_root_installation AFTER INSERT ON agent_runs BEGIN UPDATE plugin_resource_installations SET record_json=json_set(record_json,'$.admissionOpen',0); END"
    );
    try {
      await expect(
        runService.submit(
          {
            idempotencyKey: newEntityId(),
            prompt: 'Reject stale binding at commit',
            modelPreference: 'agent-binding-metadata'
          },
          { principal, agent: { agentId, installationId }, includeConnectionTools: false }
        )
      ).rejects.toMatchObject({ code: 'sqlite_compare_and_swap_failed' });
      expect((await database.query('SELECT id FROM agent_runs')).rows).toEqual([]);
      expect(
        (
          await host.runtime.context.pluginResources.installations.get(
            { kind: 'local-owner', id: owner.ownerId },
            installationId
          )
        )?.admissionOpen
      ).toBe(true);
    } finally {
      await database.query('DROP TRIGGER revoke_agent_root_installation');
    }

    await expect(
      host.runtime.context.pluginResources.resolveSkillInstallation(
        {
          ...principal,
          localOwnerAuthentication: {
            ...principal.localOwnerAuthentication!,
            ownerId: newEntityId()
          }
        },
        installationId
      )
    ).rejects.toThrow();
    expect(await storeAgentInstallations()).toEqual([]);
    await host.close();
    await expect(
      installed.consumeInstallation(principal, installationId, async () => null)
    ).rejects.toThrow();
    host = await startPersonalLocal(config, options);
    await expect.poll(ready).toBe('ready');
    expect((await selection(installationId, true)).json()).toEqual({
      ...selected.json(),
      agentInstallationRevisionId: await effectiveRevision(installationId)
    });
    const reopenedPin = await host.runtime.context.pluginResources.resolveSkillInstallation(
      principal,
      installationId
    );
    expect(reopenedPin.skillId).toBe(skillPin.skillId);
    expect(reopenedPin.storeInstallation?.installationId).toBe(installationId);
    await host.runtime.context.pluginResources.assertSkillInstallation(principal, skillPin);
    const current = (await host.runtime.context.pluginResources.installations.get(
      { kind: 'local-owner', id: owner.ownerId },
      installationId
    ))!;
    await host.runtime.context.pluginResources.installations.control(
      { kind: 'local-owner', id: owner.ownerId },
      installationId,
      {
        action: 'disable',
        expectedRevision: current.controlRevision,
        idempotencyKey: newEntityId()
      }
    );
    await expect(
      host.runtime.context.pluginResources.assertSkillInstallation(principal, skillPin)
    ).rejects.toThrow();
    const disabledSelection = await selection(installationId, true);
    expect(disabledSelection.statusCode, disabledSelection.body).toBe(409);
    expect(disabledSelection.json()).toMatchObject({
      error: { code: 'app_store_operation_stale' }
    });
    expect((await selection(secondId, true)).statusCode).toBe(200);
    const afterDisable = await searchCatalog('host');
    expect(afterDisable.statusCode, afterDisable.body).toBe(200);
    expect(afterDisable.json().items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: installationId, status: 'disabled' }),
        expect.objectContaining({ id: secondId, status: 'ready' })
      ])
    );

    expect(await storeAgentInstallations()).toEqual([]);
    const recovered = await host.app.inject({
      method: 'POST',
      url: withSkill.url,
      headers: authorized,
      payload: withSkill.payload
    });
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(recovered.json()).toEqual(withSkill.receipt);
    await host.close();
    host = await startPersonalLocal(config, { ...options, admissionRuns: false });
    expect(host.runtime.context.pluginResources.agentHost).toBeUndefined();
    const unavailable = await host.app.inject({
      method: 'POST',
      url: '/api/v1/plugin-resources/plans',
      headers: authorized,
      payload: {
        itemId: withSkill.receipt.store.item.id,
        versionId: withSkill.receipt.store.version.id,
        host: 'desktop',
        versionPolicy: 'fixed',
        configuration: []
      }
    });
    expect(unavailable.statusCode, unavailable.body).toBe(503);
    expect(unavailable.json()).toMatchObject({ error: { code: 'app_store_host_unavailable' } });
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
