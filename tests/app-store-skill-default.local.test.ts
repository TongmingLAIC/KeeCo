import { hostPluginBinding } from './helpers/host-plugin.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { SqliteRunStore, buildExecutionBinding } from '@keeco/agent-runtime';
import { appStoreSessionSelectionSchema } from '@keeco/contracts';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('publishes, installs and selects an actual native skill through the isolated local HTTP root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-native-skill-store-'));
  const key = randomBytes(32);
  const config = configSchema.parse({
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
    userTerminalHome: join(root, 'home'),
    hostKey: {
      id: 'isolated',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(config, options);
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_skill_store=${boot.token}`
    };
    const post = (url: string, payload: Record<string, unknown>) =>
      host!.app.inject({ method: 'POST', url, headers, payload });
    const created = await post('/api/v1/skill', {
      name: '隔离审阅技能',
      description: '检查输入中的事实依据。',
      instruction: '检查事实依据并保留不确定性。'
    });
    expect(created.statusCode, created.body).toBe(201);
    const skill = created.json();
    const published = await post(
      `/api/v1/skill/revisions/${skill.latestRevisionId}/plugin-publications`,
      { idempotencyKey: 'publish-native', visibility: 'owner' }
    );
    expect(published.statusCode, published.body).toBe(200);
    const publication = published.json();
    const item = await host.app.inject({
      url: `/api/v1/plugin-resources/items/${publication.item.id}`,
      headers
    });
    expect(item.statusCode, item.body).toBe(200);
    expect(item.json().installationHosts).toEqual(['desktop']);
    const planned = await post('/api/v1/plugin-resources/plans', {
      itemId: publication.item.id,
      versionId: publication.version.id,
      host: 'desktop',
      versionPolicy: 'fixed',
      configuration: []
    });
    expect(planned.statusCode, planned.body).toBe(200);
    const committed = await post(`/api/v1/plugin-resources/plans/${planned.json().id}/commit`, {
      idempotencyKey: 'install-native'
    });
    expect(committed.statusCode, committed.body).toBe(200);
    const installationId = committed.json().installation.id;
    const path = `/api/v1/plugin-resources/installations/${installationId}`;
    const selection = () => post(`${path}/session-selection`, {});
    await expect.poll(async () => (await selection()).statusCode).toBe(200);
    expect(appStoreSessionSelectionSchema.parse((await selection()).json())).toEqual({
      skills: [
        {
          skillId: skill.id,
          revisionId: skill.latestRevisionId,
          storeInstallationId: installationId,
          storeInstallationRevisionId: (await host.app.inject({ url: path, headers })).json()
            .installation.effectiveRevisionId
        }
      ]
    });
    const detail = await host.app.inject({ url: path, headers });
    expect(detail.json().actions).toMatchObject({
      useInSessionAvailable: true,
      openAvailable: false
    });
    const impact = await host.app.inject({ url: `${path}/uninstall-impact`, headers });
    expect(impact.statusCode, impact.body).toBe(200);
    expect(impact.json()).toMatchObject({
      installationId,
      available: true,
      activeRunIds: [],
      effects: { sourceContent: 'retained', otherInstallations: 'retained', newUses: 'denied' }
    });
    const usage = await host.app.inject({ url: `${path}/usage`, headers });
    expect(usage.statusCode, usage.body).toBe(200);
    expect(usage.json()).toEqual({ available: true, records: [], nextCursor: null });
    const owner = (await host.owners.current())!;
    const db = host.runtime.context.sqliteDatabase;
    const proof = await (
      await openSqliteAuthorityCeilingSource(db)
    ).ceiling({
      subject: { kind: 'local-owner', ownerId: owner.ownerId },
      workspaceId: 'personal'
    });
    if (!proof.ok || !proof.facts.localOwnerAuthentication) throw new Error('owner proof missing');
    const principal = {
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      subject: { kind: 'user' as const, id: owner.userId },
      source: 'trusted-local' as const,
      delegatedBy: null,
      localOwnerAuthentication: proof.facts.localOwnerAuthentication
    };
    const pin = await host.runtime.context.pluginResources.skillHost!.resolveInstallation(
      principal,
      installationId
    );
    const store = await SqliteRunStore.open(db);
    const budget = { maxCalls: 8, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 };
    const runIds: string[] = [];
    for (const variant of ['bound', 'bound', 'legacy', 'foreign'] as const) {
      const runId = newEntityId();
      const actor =
        variant === 'foreign'
          ? {
              ...principal,
              localOwnerAuthentication: {
                ...principal.localOwnerAuthentication,
                ownerId: newEntityId()
              }
            }
          : principal;
      const { storeInstallation: _origin, ...legacy } = pin;
      const binding = buildExecutionBinding({
        principal: actor,
        agent: null,
        model: null,
        skills: [variant === 'legacy' ? legacy : pin],
        budget,
        tools: [],
        targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
        compilerVersion: 'execution-binding-compiler/v1'
      });
      await store.submitRun({
        runId,
        taskId: newEntityId(),
        tenantId: owner.tenantId,
        workspaceId: 'personal',
        authority: 'isolated-ledger-only',
        idempotencyKey: runId,
        idempotencyDigest: runId,
        prompt: 'private prompt must not appear in usage',
        tools: [],
        budget,
        binding,
        principal: actor,
        history: null,
        executionKind: 'harness',
        approvalMode: 'on_demand',
        now: new Date()
      });
      if (variant === 'bound') runIds.push(runId);
    }
    const first = await host.app.inject({ url: `${path}/usage?limit=1`, headers });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().records).toHaveLength(1);
    expect(first.json().records[0]).toMatchObject({
      runId: runIds[0],
      evidence: 'run-binding',
      versionId: publication.version.id,
      investigation: {
        initiator: { kind: 'local-owner', ownerId: owner.ownerId },
        agentId: null,
        versionLabel: publication.version.label,
        destination: null,
        navigation: null
      }
    });
    const second = await host.app.inject({
      url: `${path}/usage?limit=1&after=${first.json().nextCursor}`,
      headers
    });
    expect(second.json().records[0].runId).toBe(runIds[1]);
    expect(second.json().nextCursor).toBeNull();
    expect(first.body + second.body).not.toContain('private prompt');
    const currentImpact = await host.app.inject({ url: `${path}/uninstall-impact`, headers });
    expect(currentImpact.json().activeRunIds.sort()).toEqual([...runIds].sort());
    const sessions = await hostPluginBinding(host, 'sessions');
    const retiredUsage = await host.app.inject({
      url: `/api/v1/plugin-resources/installations/${sessions.installationId}/usage`,
      headers
    });
    expect(retiredUsage.statusCode).toBe(404);
    await host.close();
    host = await startPersonalLocal(config, options);
    await expect.poll(async () => (await selection()).statusCode).toBe(200);
    expect((await selection()).json().skills[0].storeInstallationId).toBe(installationId);
    const revoked = await post(`/api/v1/skill/revisions/revocations?id=${skill.latestRevisionId}`, {
      reasonCode: 'owner-revoked'
    });
    expect(revoked.statusCode, revoked.body).toBe(201);
    expect((await selection()).statusCode).not.toBe(200);
    expect(
      (await host.app.inject({ url: path, headers })).json().actions.useInSessionAvailable
    ).toBe(false);
    const removal = (await host.app.inject({ url: `${path}/uninstall-impact`, headers })).json();
    expect(
      (
        await post(`${path}/control`, {
          action: 'uninstall',
          expectedRevision: removal.controlRevision + 1,
          idempotencyKey: 'stale-removal'
        })
      ).statusCode
    ).toBe(409);
    const removed = await post(`${path}/control`, {
      action: 'uninstall',
      expectedRevision: removal.controlRevision,
      idempotencyKey: 'remove-native'
    });
    expect(removed.statusCode, removed.body).toBe(200);
    expect(removed.json().installation.admissionOpen).toBe(false);
    await expect
      .poll(async () => {
        await host!.runtime.context.pluginResources.skillHost!.tick();
        return (await host!.app.inject({ url: path, headers })).json().installation
          .realizationState;
      })
      .toBe('uninstalled');
    const retainedSkill = await host.app.inject({
      url: `/api/v1/skill/detail?id=${skill.id}`,
      headers
    });
    expect(retainedSkill.statusCode, retainedSkill.body).toBe(200);
    expect(
      (await host.app.inject({ url: `${path}/usage`, headers }))
        .json()
        .records.map((record: { runId: string }) => record.runId)
    ).toEqual(runIds);
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
