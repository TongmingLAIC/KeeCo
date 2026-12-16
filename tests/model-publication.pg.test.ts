import { temporaryConsoleSource } from './helpers/console-plugins.js';
import { managementCookie } from './helpers/account-world.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { cordisOfficeMount } from './helpers/cordis-office-mount.js';
import { Context } from '@keeco/cordis';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { enterpriseModelAccessAllowed } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { PgRunStore } from '@keeco/agent-runtime';
import { SkillService, SqlSkillStore, SqlSkillPublicationStore } from '@keeco/skills';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  AgentLifecycleService,
  parseAgentSpec,
  isGraphAgentSpec,
  CandidateConfigurationService,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import {
  createModelProviderFetch,
  ModelPublicationRevisionService,
  SqlModelPublicationRevisionStore,
  TenantScopeModelAccessPolicy,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import {
  agentPinAuthorityOf,
  composeExecutionWorker,
  modelPublicationResolver
} from '@keeco/execution-plane';
import { buildApp } from '../apps/api/src/app.js';
import { fixtures } from './helpers/graph-driver-fixtures.js';

const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function world() {
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw new Error('Integration database required');
  const schema = `model_publication_${randomBytes(8).toString('hex')}`;
  const database = boundedTestDatabase(loaded.database, schema);
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  const config = configSchema.parse({
    consolePlugins: await temporaryConsoleSource(cleanup),
    database,
    logging: { level: 'silent' },
    secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
  });
  const { app } = await buildApp(config, {
    modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
  });
  cleanup.push(() => app.close());
  const catalog = new SqlModelCatalogStore(postgresEngine(pool, { detached: true }), {
    preferences: { owner: 'account' }
  });
  const revisions = new SqlModelPublicationRevisionStore(postgresEngine(pool, { detached: true }));
  const service = new ModelPublicationRevisionService(
    catalog,
    new TenantScopeModelAccessPolicy(catalog, undefined, undefined, (principal, model) =>
      model.ownerUserId !== null
        ? Promise.resolve(true)
        : enterpriseModelAccessAllowed(
            pool,
            { user: { id: principal.userId, tenantId: principal.tenantId } },
            model.tenantId,
            model.id
          )
    ),
    revisions
  );
  const platform = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
    personalDataOwner: 'accountId'
  });
  const lifecycle = new AgentLifecycleService(platform);
  const configurations = new CandidateConfigurationService(platform, {
    models: modelPublicationResolver(service)
  });
  async function register(name: string) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: `${name}@example.test`,
        password: 'publication-password-123'
      }
    });
    expect(response.statusCode, response.body).toBe(201);
    const raw = response.headers['set-cookie'];
    const cookie = (Array.isArray(raw) ? raw[0]! : raw!).split(';')[0]!;
    const me = (await app.inject({ url: '/api/v1/me', headers: { cookie } })).json();
    return { cookie, actor: { tenantId: me.tenantId as string, userId: me.id as string } };
  }
  return {
    pool,
    app,
    config,
    catalog,
    revisions,
    service,
    platform,
    lifecycle,
    configurations,
    register
  };
}

async function loopbackProvider() {
  const requests: { model: unknown; authorization: string | undefined; messages: unknown }[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      requests.push({
        model: body['model'],
        authorization: request.headers.authorization,
        messages: body['messages']
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Selected model replied.' },
              finish_reason: 'stop'
            }
          ],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
        })
      );
    });
  });
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests };
}

describePg('personal model publication revisions', () => {
  it('requires current team-model grants and refuses tampered snapshot contents', async () => {
    const { pool, app, catalog, revisions, service, register } = await world();
    const owner = await register('owner');
    const member = await register('member');
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/team-spaces',
      headers: { cookie: owner.cookie },
      payload: { name: 'Models' }
    });
    expect(created.statusCode, created.body).toBe(201);
    const team = created.json();
    const invitation = await app.inject({
      method: 'POST',
      url: `/api/v1/team-spaces/${team.id}/invitations`,
      headers: { cookie: owner.cookie },
      payload: {}
    });
    expect(invitation.statusCode).toBe(201);
    const accepted = await app.inject({
      method: 'POST',
      url: '/api/v1/team-spaces/invitations/accept',
      headers: { cookie: member.cookie },
      payload: { token: invitation.json().token }
    });
    expect(accepted.statusCode).toBe(200);
    const memberId = accepted.json().contextId as string;
    const target = `resourceTenantId=${encodeURIComponent(team.id)}`;
    const headers = {
      cookie: await managementCookie(app, owner.cookie, 'publication-password-123', team.id),
      'x-keeco-credential-audience': 'management'
    };
    const memberHeaders = { cookie: member.cookie };
    const provider = await app.inject({
      method: 'POST',
      url: `/api/v1/model-providers?${target}`,
      headers,
      payload: {
        providerKey: 'private-team',
        name: 'Member-owned connection',
        baseUrl: 'https://private.example.invalid/v1',
        apiKey: 'fixture-key'
      }
    });
    expect(provider.statusCode, provider.body).toBe(201);
    const model = await app.inject({
      method: 'POST',
      url: `/api/v1/models?${target}`,
      headers,
      payload: {
        providerId: provider.json().data.id,
        modelId: 'team-private',
        upstreamModelId: 'upstream',
        name: 'Private model'
      }
    });
    expect(model.statusCode, model.body).toBe(201);
    const modelId = model.json().data.id as string;
    const ownerGrant = await app.inject({
      method: 'POST',
      url: `/api/v1/model-grants?${target}`,
      headers,
      payload: { modelCatalogId: modelId, scope: 'user', subjectId: team.contextId }
    });
    expect(ownerGrant.statusCode, ownerGrant.body).toBe(201);
    const url = `/api/v1/models/${modelId}/publication-revisions?${target}`;
    const captured = await app.inject({ method: 'POST', url, headers, payload: {} });
    expect(captured.statusCode).toBe(201);
    const digest = captured.json().revisionDigest as string;
    const actor = { tenantId: team.id as string, userId: memberId };
    expect(
      (await app.inject({ method: 'POST', url, headers: memberHeaders, payload: {} })).statusCode
    ).toBe(404);
    await expect(service.resolve(actor, digest)).rejects.toMatchObject({
      code: 'modelhub_not_found'
    });
    const grantId = newEntityId();
    await catalog.createGrant({
      id: grantId,
      tenantId: team.id,
      modelCatalogId: modelId,
      scope: 'user',
      subjectId: memberId,
      status: 'active'
    });
    expect((await service.resolve(actor, digest)).revisionDigest).toBe(digest);
    const granted = await app.inject({ method: 'POST', url, headers: memberHeaders, payload: {} });
    expect(granted.statusCode).toBe(201);
    expect(granted.json().revisionDigest).toBe(digest);
    expect(granted.body).not.toContain('private.example.invalid');
    await catalog.deleteGrant(team.id, grantId);
    await expect(service.resolve(actor, digest)).rejects.toMatchObject({
      code: 'modelhub_not_found'
    });
    expect(
      (await app.inject({ method: 'POST', url, headers: memberHeaders, payload: {} })).statusCode
    ).toBe(404);
    const stored = await revisions.read(team.id, digest);
    expect(stored?.baseUrl).toBe('https://private.example.invalid/v1');
    await pool.query(
      "UPDATE model_publication_revisions SET snapshot=jsonb_set(snapshot, '{baseUrl}', '\"https://tampered.example.invalid/v1\"'::jsonb) WHERE tenant_id=$1 AND revision_digest=$2",
      [team.id, digest]
    );
    await expect(revisions.read(team.id, digest)).rejects.toThrow('integrity failure');
    await expect(
      modelPublicationResolver(service).resolveModelRevision(
        { tenantId: team.id, userId: team.contextId },
        { id: 'chat', kind: 'model', revisionDigest: digest }
      )
    ).rejects.toMatchObject({ code: 'candidate_configuration_resolvers_unavailable' });
    const skillDomain = new SkillService(
      new SqlSkillStore(postgresEngine(pool, { detached: true }))
    );
    const skill = await skillDomain.createSkill({
      tenantId: team.id,
      key: 'shared-instruction',
      name: 'Shared instruction',
      actor: team.contextId
    });
    const publishedSkill = await skillDomain.publishRevision({
      tenantId: team.id,
      skillId: skill.id,
      actor: team.contextId,
      manifest: {
        instructionTemplate: 'Team shared instruction',
        operations: ['execute'],
        inputSchemaDigest: `sha256:${'a'.repeat(64)}`,
        outputSchemaDigest: `sha256:${'b'.repeat(64)}`
      }
    });
    const skillUrl = `/api/v1/skill/revisions/${publishedSkill.revision.id}/publication-revisions`;
    const ownerPin = await app.inject({ method: 'POST', url: skillUrl, headers, payload: {} });
    const memberPin = await app.inject({
      method: 'POST',
      url: skillUrl,
      headers: memberHeaders,
      payload: {}
    });
    expect(ownerPin.statusCode, ownerPin.body).toBe(201);
    expect(memberPin.statusCode, memberPin.body).toBe(201);
    expect(memberPin.json()).toEqual(ownerPin.json());
    expect(
      (
        await app.inject({
          method: 'POST',
          url: skillUrl,
          headers: { cookie: (await register('outsider')).cookie },
          payload: {}
        })
      ).statusCode
    ).toBe(403);
    const left = await app.inject({
      method: 'POST',
      url: '/api/v1/account/contexts/leave',
      headers: { cookie: member.cookie },
      payload: { contextId: memberId }
    });
    expect(left.statusCode, left.body).toBe(200);
    expect(
      (await app.inject({ method: 'POST', url: skillUrl, headers: memberHeaders, payload: {} }))
        .statusCode
    ).toBe(403);
    expect(
      (await app.inject({ method: 'POST', url: skillUrl, headers, payload: {} })).statusCode
    ).toBe(201);
  });

  it.each(['loop', 'graph'] as const)(
    'captures without admin rights and executes the published %s with its pinned model and skill across worker recovery',
    async (kind) => {
      const context = await world();
      const { pool, config, service, lifecycle, configurations, register } = context;
      let app = context.app;
      const selected = await loopbackProvider();
      const shared = await loopbackProvider();
      const person = await register('author');
      const other = await register('other');
      const headers = { cookie: person.cookie, origin: 'http://localhost' };
      const providerResponse = await app.inject({
        method: 'POST',
        url: '/api/v1/model-providers?scope=own',
        headers,
        payload: {
          providerKey: 'own',
          name: 'Personal connection',
          baseUrl: selected.baseUrl,
          apiKey: 'fixture-secret-never-in-snapshot'
        }
      });
      expect(providerResponse.statusCode, providerResponse.body).toBe(201);
      const provider = providerResponse.json().data;
      const modelResponse = await app.inject({
        method: 'POST',
        url: '/api/v1/models?scope=own',
        headers,
        payload: {
          providerId: provider.id,
          modelId: 'personal-model',
          upstreamModelId: 'upstream-v1',
          name: 'Personal model'
        }
      });
      expect(modelResponse.statusCode, modelResponse.body).toBe(201);
      const model = modelResponse.json().data;
      // A distinct, accessible shared catalog has exactly the same public name.
      const teamResponse = await app.inject({
        method: 'POST',
        url: '/api/v1/team-spaces',
        headers: { cookie: other.cookie },
        payload: { name: 'Shared model fixture' }
      });
      expect(teamResponse.statusCode, teamResponse.body).toBe(201);
      const team = teamResponse.json();
      const invite = await app.inject({
        method: 'POST',
        url: `/api/v1/team-spaces/${team.id}/invitations`,
        headers: { cookie: other.cookie },
        payload: {}
      });
      expect(invite.statusCode, invite.body).toBe(201);
      const joined = await app.inject({
        method: 'POST',
        url: '/api/v1/team-spaces/invitations/accept',
        headers,
        payload: { token: invite.json().token }
      });
      expect(joined.statusCode, joined.body).toBe(200);
      const sharedTarget = `resourceTenantId=${encodeURIComponent(team.id)}`;
      const managementHeaders = {
        cookie: await managementCookie(app, other.cookie, 'publication-password-123', team.id),
        'x-keeco-credential-audience': 'management'
      };
      const sharedProvider = await app.inject({
        method: 'POST',
        url: `/api/v1/model-providers?${sharedTarget}`,
        headers: managementHeaders,
        payload: {
          providerKey: 'shared',
          name: 'Shared connection',
          baseUrl: shared.baseUrl,
          apiKey: 'shared-fixture-key'
        }
      });
      expect(sharedProvider.statusCode, sharedProvider.body).toBe(201);
      const sharedModel = await app.inject({
        method: 'POST',
        url: `/api/v1/models?${sharedTarget}`,
        headers: managementHeaders,
        payload: {
          providerId: sharedProvider.json().data.id,
          modelId: 'personal-model',
          upstreamModelId: 'shared-upstream',
          name: 'Shared model'
        }
      });
      expect(sharedModel.statusCode, sharedModel.body).toBe(201);
      const sharedGrant = await app.inject({
        method: 'POST',
        url: `/api/v1/model-grants?${sharedTarget}`,
        headers: managementHeaders,
        payload: {
          modelCatalogId: sharedModel.json().data.id,
          scope: 'user',
          subjectId: joined.json().contextId
        }
      });
      expect(sharedGrant.statusCode, sharedGrant.body).toBe(201);
      await pool.query('DELETE FROM identity_user_roles WHERE user_id=$1', [person.actor.userId]);
      await pool.query("UPDATE identity_users SET roles='[]'::jsonb WHERE id=$1", [
        person.actor.userId
      ]);
      const skillResponse = await app.inject({
        method: 'POST',
        url: '/api/v1/skill',
        headers,
        payload: { key: 'personal-instruction', name: 'Personal instruction' }
      });
      expect(skillResponse.statusCode, skillResponse.body).toBe(201);
      const skillRevision = await app.inject({
        method: 'POST',
        url: `/api/v1/skill/revisions?id=${skillResponse.json().id}`,
        headers,
        payload: {
          manifest: {
            instructionTemplate: 'PERSONAL_PUBLICATION_SKILL_CANARY',
            operations: ['execute'],
            inputSchemaDigest: `sha256:${'a'.repeat(64)}`,
            outputSchemaDigest: `sha256:${'b'.repeat(64)}`
          }
        }
      });
      expect(skillRevision.statusCode, skillRevision.body).toBe(201);
      expect((await app.inject({ url: '/api/v1/model-providers', headers })).statusCode).toBe(403);
      const skillCaptureUrl = `/api/v1/skill/revisions/${skillRevision.json().id}/publication-revisions`;
      expect(
        (await app.inject({ method: 'POST', url: skillCaptureUrl, payload: {} })).statusCode
      ).toBe(401);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: skillCaptureUrl,
            headers: { cookie: other.cookie },
            payload: {}
          })
        ).statusCode
      ).toBe(403);
      const skillCapture = await app.inject({
        method: 'POST',
        url: skillCaptureUrl,
        headers,
        payload: {}
      });
      expect(skillCapture.statusCode, skillCapture.body).toBe(201);
      const skillPin = skillCapture.json();
      expect(skillCapture.body).not.toContain('PERSONAL_PUBLICATION_SKILL_CANARY');
      expect(
        (await app.inject({ method: 'POST', url: skillCaptureUrl, headers, payload: {} })).json()
      ).toEqual(skillPin);
      const captureUrl = `/api/v1/models/${model.id}/publication-revisions`;
      expect((await app.inject({ method: 'POST', url: captureUrl, payload: {} })).statusCode).toBe(
        401
      );
      const deniedCapture = await app.inject({
        method: 'POST',
        url: captureUrl,
        headers: { cookie: other.cookie },
        payload: {}
      });
      expect(deniedCapture.statusCode, deniedCapture.body).toBe(403);
      expect(deniedCapture.body).not.toMatch(/fixture-secret|baseUrl|revisionDigest/);
      const capture = () => app.inject({ method: 'POST', url: captureUrl, headers, payload: {} });
      const captured = await capture();
      expect(captured.statusCode, captured.body).toBe(201);
      expect(captured.json().ingressProtocol).toBe('openai.chat');
      const revisionDigest = captured.json().revisionDigest as string;
      expect(captured.body).not.toContain('fixture-secret');
      expect(captured.body).not.toContain('baseUrl');
      expect((await capture()).json()).toEqual(captured.json());
      const rows = await pool.query(
        'SELECT snapshot FROM model_publication_revisions WHERE tenant_id=$1',
        [person.actor.tenantId]
      );
      expect(rows.rowCount).toBe(1);
      expect(JSON.stringify(rows.rows)).not.toMatch(/credentialRef|apiKey|fixture-secret/);
      await expect(service.resolve(other.actor, revisionDigest)).rejects.toMatchObject({
        code: 'modelhub_not_found'
      });

      const graphSpec = parseAgentSpec(fixtures.runnableAgent);
      if (!isGraphAgentSpec(graphSpec)) throw new Error('Graph fixture required');
      graphSpec.dependencyRequirements = [
        { id: 'chat', kind: 'model', revisionDigest },
        { id: 'instructions', kind: 'skill', revisionDigest: skillPin.revisionDigest }
      ];
      for (const node of graphSpec.graph.nodes)
        if (node.kind === 'AgentStep') node.config.agentStep.modelDependencyId = 'chat';
      const createdAgent = await app.inject({
        method: 'POST',
        url: '/api/v1/agents',
        headers,
        payload: {
          name: 'Publication test',
          spec:
            kind === 'graph'
              ? graphSpec
              : {
                  apiVersion: 'agent.tlaic.io/v1alpha1',
                  kind: 'Agent',
                  metadata: { key: 'publication-test', name: 'Publication test' },
                  instructions: { system: 'Use the selected personal model.' },
                  executionRequirements: {
                    networkPolicy: 'isolated',
                    deploymentTarget: 'platform',
                    sandboxProvider: ''
                  },
                  dependencyRequirements: [
                    { id: 'chat', kind: 'model', revisionDigest },
                    { id: 'instructions', kind: 'skill', revisionDigest: skillPin.revisionDigest }
                  ],
                  pluginBindings: [],
                  graph: { nodes: [], controlEdges: [] },
                  triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
                }
        }
      });
      expect(createdAgent.statusCode, createdAgent.body).toBe(201);
      const agent = createdAgent.json() as { id: string };

      // Use the unchanged page's construction request, followed by its plugin,
      // validation, admission and release sequence. No pre-inserted build/approval.
      const built = await app.inject({
        method: 'POST',
        url: `/api/v1/agents/construction-runs?agentId=${agent.id}`,
        headers,
        payload: {
          expectedDraftVersion: 1,
          idempotencyKey: 'personal-publication',
          source: { kind: 'native', version: 'native/v1', native: {} }
        }
      });
      expect(built.statusCode, built.body).toBe(202);
      expect(built.json().status).toBe('succeeded');
      const candidate = await lifecycle.getCandidate(
        person.actor.tenantId,
        built.json().candidateId
      );
      const plugins = await app.inject({
        method: 'POST',
        url: `/api/v1/agents/candidates/plugin-resolutions?agentId=${agent.id}&candidateId=${candidate.id}`,
        headers,
        payload: { selections: [] }
      });
      expect(plugins.statusCode, plugins.body).toBe(201);
      const admissionUrl = `/api/v1/agents/candidates/admission-decisions?agentId=${agent.id}&candidateId=${candidate.id}`;
      const forged = await app.inject({
        method: 'POST',
        url: admissionUrl,
        headers,
        payload: { outcome: 'approved', attestation: 'forged' }
      });
      expect(forged.statusCode).toBe(400);
      const validation = await app.inject({
        method: 'POST',
        url: `/api/v1/agents/candidates/validations?agentId=${agent.id}&candidateId=${candidate.id}`,
        headers,
        payload: {}
      });
      expect(validation.statusCode, validation.body).toBe(200);
      expect(
        validation.json().every((row: { result: string }) => row.result === 'passed'),
        validation.body
      ).toBe(true);
      const admitted = await app.inject({
        method: 'POST',
        url: admissionUrl,
        headers,
        payload: {}
      });
      expect(admitted.statusCode, admitted.body).toBe(201);
      expect(admitted.json().decision.outcome).toBe('approved');
      const revision = admitted.json().revision as { id: string };
      const published = await app.inject({
        method: 'POST',
        url: `/api/v1/agents/releases?agentId=${agent.id}`,
        headers,
        payload: { revisionId: revision.id, channel: 'stable' }
      });
      // The store cannot attest this model closure. Personal activation retains
      // its original model and skill revisions for the owner's own worker.
      expect(published.statusCode, published.body).toBe(kind === 'graph' ? 422 : 403);
      expect(published.json().error.code).toBe(
        kind === 'graph' ? 'native_execution_unsupported' : 'agent_admission_forbidden'
      );
      const activated = await app.inject({
        method: 'POST',
        url: '/api/v1/agents/personal-use-activation',
        headers,
        payload: { agentId: agent.id, revisionId: revision.id }
      });
      expect(activated.statusCode, activated.body).toBe(201);
      expect(activated.json().release.audience).toBe('personal');
      const installation = activated.json().installation as { id: string };
      const sessionCatalog = await app.inject({ url: '/api/self/v1/agent-center/agents', headers });
      expect(sessionCatalog.statusCode, sessionCatalog.body).toBe(200);
      expect(sessionCatalog.json().data).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: agent.id })])
      );
      // Inspect the closure only after the page sequence has created it.
      const resolutionUrl = `/api/v1/agents/candidates/configuration-resolution?agentId=${agent.id}&candidateId=${candidate.id}`;
      const resolved = await app.inject({
        method: 'POST',
        url: resolutionUrl,
        headers,
        payload: {}
      });
      expect(resolved.statusCode, resolved.body).toBe(201);
      expect(resolved.json().models).toMatchObject([
        { dependencyId: 'chat', catalogId: model.id, revisionDigest }
      ]);
      expect(resolved.body).not.toContain('baseUrl');
      const sealed = await configurations.getCandidateConfiguration(
        person.actor,
        agent.id,
        candidate.id
      );
      expect(sealed.models[0]?.baseUrl).toBe(selected.baseUrl);
      const execution = await agentPinAuthorityOf(
        lifecycle,
        configurations
      ).resolveInstalledRelease({
        tenantId: person.actor.tenantId,
        agentId: agent.id
      });
      expect(execution.configuration?.models).toEqual([
        {
          dependencyId: 'chat',
          modelId: 'personal-model',
          revisionDigest,
          modelCatalogId: model.id,
          routeId: sealed.models[0]!.providerRouteId,
          providerId: provider.id,
          routeProtocol: 'openai.chat',
          routing: { version: 1, protocol: 'openai.chat' },
          upstreamModelId: 'upstream-v1',
          providerBaseUrl: selected.baseUrl
        }
      ]);

      // Persist a run, dispose the submitting worker, then execute from a new
      // production worker. Construction, validation and approval above are real;
      // model responses still come from the local HTTP protocol fixture.
      await app.close();
      const createWorker = async () => {
        const runtimeContext = new Context();
        const worker = await composeExecutionWorker({
          modelProviderFetch: createModelProviderFetch({ allowPrivate: true }),
          mountOffice: cordisOfficeMount(),
          context: runtimeContext,
          config
        });
        return {
          ...worker,
          service: kind === 'graph' ? runtimeContext.workflowRuns.runs : worker.service
        };
      };
      const submittingWorker = await createWorker();
      cleanup.push(() => submittingWorker.close());
      const submitted = await submittingWorker.service.submit(
        {
          idempotencyKey: 'selected-model-restart',
          prompt:
            kind === 'graph'
              ? JSON.stringify({ question: 'Reply with the selected model.' })
              : 'Reply with the selected model.'
        },
        {
          principal: {
            tenantId: person.actor.tenantId,
            workspaceId: config.runtime.workspaceId,
            subject: { kind: 'user', id: person.actor.userId },
            source: 'http-session',
            delegatedBy: null
          },
          agent: { agentId: agent.id, installationId: installation.id }
        }
      );
      expect(submitted.outcome, JSON.stringify(submitted)).toBe('created');
      if (submitted.outcome !== 'created') throw new Error('Run refused');
      expect(
        (submitted.run.binding?.model ?? submitted.run.binding?.graph?.models[0]?.model)
          ?.modelCatalogId
      ).toBe(model.id);
      await submittingWorker.close();
      expect(selected.requests).toHaveLength(0);
      const recoveringWorker = await createWorker();
      cleanup.push(() => recoveringWorker.close());
      const runs = new PgRunStore(pool);
      for (let pass = 0; pass < 8; pass++) {
        await recoveringWorker.runOnce();
        const run = await runs.getRun(submitted.run.id);
        if (run && ['succeeded', 'failed', 'canceled'].includes(run.status)) break;
      }
      const completed = await runs.getRun(submitted.run.id);
      expect(completed?.status, JSON.stringify(completed)).toBe('succeeded');
      expect(
        (completed?.binding?.model ?? completed?.binding?.graph?.models[0]?.model)?.modelCatalogId
      ).toBe(model.id);
      expect(selected.requests).toMatchObject([
        { model: 'upstream-v1', authorization: 'Bearer fixture-secret-never-in-snapshot' }
      ]);
      expect(JSON.stringify(selected.requests[0]?.messages)).toContain(
        'PERSONAL_PUBLICATION_SKILL_CANARY'
      );
      expect(shared.requests).toHaveLength(0);
      const pending = await recoveringWorker.service.submit(
        {
          idempotencyKey: 'skill-revoked-before-dispatch',
          prompt:
            kind === 'graph'
              ? JSON.stringify({ question: 'Use the published skill.' })
              : 'Use the published skill.'
        },
        {
          principal: {
            tenantId: person.actor.tenantId,
            workspaceId: config.runtime.workspaceId,
            subject: { kind: 'user', id: person.actor.userId },
            source: 'http-session',
            delegatedBy: null
          },
          agent: { agentId: agent.id, installationId: installation.id }
        }
      );
      expect(pending.outcome).toBe('created');
      if (pending.outcome !== 'created') throw new Error('Run refused');
      await new SkillService(
        new SqlSkillStore(postgresEngine(pool, { detached: true }))
      ).revokeRevision({
        tenantId: person.actor.tenantId,
        revisionId: skillRevision.json().id,
        actor: person.actor.userId,
        reasonCode: 'test_revocation'
      });
      await recoveringWorker.runOnce();
      // B07/V92 freeze-the-pin: this run SEALED its skill pin at submission,
      // before the revocation — the pin, not current metadata, decides, so the
      // dispatch serves the frozen bytes and the run succeeds (pinned by
      // tests/p13-skills-pinned-bytes.test.ts). Revocation is enforced one line
      // later where the contract requires it: NEW seals are refused outright.
      expect((await runs.getRun(pending.run.id))?.status).toBe('succeeded');
      expect(selected.requests).toHaveLength(2);
      // The revoked revision's frozen instruction still reached the model.
      expect(JSON.stringify(selected.requests[1]?.messages)).toContain(
        'PERSONAL_PUBLICATION_SKILL_CANARY'
      );
      expect(shared.requests).toHaveLength(0);
      await recoveringWorker.close();
      const reopened = await buildApp(config, {
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
      });
      app = reopened.app;
      cleanup.push(() => reopened.app.close());
      expect(
        (await app.inject({ method: 'POST', url: skillCaptureUrl, headers, payload: {} }))
          .statusCode
      ).toBe(409);
      const revokedResolution = await app.inject({
        method: 'POST',
        url: resolutionUrl,
        headers,
        payload: {}
      });
      expect(revokedResolution.statusCode).toBe(400);
      expect(revokedResolution.json().error.code).toBe('deployment_dependency_unresolved');
      await pool.query(
        'UPDATE skill_publication_revisions SET entry_content_digest=$1 WHERE tenant_id=$2',
        [`sha256:${'f'.repeat(64)}`, person.actor.tenantId]
      );
      await expect(
        new SqlSkillPublicationStore(postgresEngine(pool, { detached: true })).read(
          person.actor.tenantId,
          skillPin.revisionDigest
        )
      ).rejects.toThrow('integrity failure');

      const updateProvider = (payload: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url: `/api/v1/model-providers/update?scope=own&id=${provider.id}`,
          headers,
          payload
        });
      expect((await updateProvider({ apiKey: 'rotated-fixture-secret' })).statusCode).toBe(200);
      expect((await capture()).json().revisionDigest).toBe(revisionDigest);
      expect((await service.resolve(person.actor, revisionDigest)).revisionDigest).toBe(
        revisionDigest
      );
      expect(
        (
          await updateProvider({
            baseUrl: 'https://changed.example.invalid/v1',
            apiKey: 'changed-fixture'
          })
        ).statusCode
      ).toBe(200);
      expect((await service.resolve(person.actor, revisionDigest)).revisionDigest).toBe(
        revisionDigest
      );
      const changed = await app.inject({
        method: 'POST',
        url: resolutionUrl,
        headers,
        payload: {}
      });
      expect(changed.statusCode, changed.body).toBe(400);
      expect(changed.json().error.code).toBe('deployment_dependency_unresolved');
      expect(
        (await configurations.getCandidateConfiguration(person.actor, agent.id, candidate.id))
          .closureDigest
      ).toBe(sealed.closureDigest);
      const updated = await capture();
      expect(updated.statusCode).toBe(201);
      expect(updated.json().revisionDigest).not.toBe(revisionDigest);
      expect((await pool.query('SELECT 1 FROM model_publication_revisions')).rowCount).toBe(2);

      for (const baseUrl of [
        'https://user:password-in-url@example.invalid/v1',
        'https://example.invalid/v1?api_key=key-in-query',
        'https://example.invalid/v1#token-in-fragment'
      ]) {
        const denied = await updateProvider({ baseUrl, apiKey: 'fixture' });
        expect(denied.statusCode, denied.body).toBe(400);
        expect(denied.body).not.toContain(baseUrl);
      }
      expect((await pool.query('SELECT 1 FROM model_publication_revisions')).rowCount).toBe(2);

      const purgeCheck = await pool.connect();
      try {
        await purgeCheck.query('BEGIN');
        await purgeCheck.query("SET LOCAL keeco.purge = 'on'");
        await expect(
          purgeCheck.query('DELETE FROM model_source_evidence WHERE tenant_id=$1', [
            person.actor.tenantId
          ])
        ).rejects.toThrow('model_source_immutable');
      } finally {
        await purgeCheck.query('ROLLBACK');
        purgeCheck.release();
      }

      const closed = await app.inject({
        method: 'POST',
        url: '/api/v1/account/close',
        headers,
        payload: { currentPassword: 'publication-password-123', confirmation: 'close-account' }
      });
      expect(closed.statusCode, closed.body).toBe(200);
      expect(
        (
          await pool.query('SELECT 1 FROM skill_publication_revisions WHERE tenant_id=$1', [
            person.actor.tenantId
          ])
        ).rowCount
      ).toBe(0);
      expect(
        (
          await pool.query('SELECT 1 FROM model_publication_revisions WHERE tenant_id=$1', [
            person.actor.tenantId
          ])
        ).rowCount
      ).toBe(0);
    }
  );
});
