import { acceptancePath } from '../scripts/acceptance/acceptance-location.mjs';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { openSqliteAccountConnections, openSqliteDeviceTrustStore } from '@keeco/identity';
import type { KeeCoCreationCandidate, KeeCoCreationRelease } from '@keeco/contracts';
import { nativeCreationFiles } from '../apps/api/src/keeco-creation-candidate.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { SecretsAccessOutboundSealer } from '../apps/api/src/outbound-enrollment.js';
import { connectedAuthoringModels } from '../apps/api/src/local-authoring-models.js';
import { LocalConnectedModels } from '../apps/api/src/local-connected-models.js';

it(
  'creates and optimizes a Skill through the authorized connection with an empty local model catalog',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-creator-connected-'));
    const key = randomBytes(32);
    const remoteAccount = newEntityId(),
      remoteTenant = newEntityId(),
      resourceId = newEntityId();
    const cookieName = 'creator_' + randomBytes(6).toString('hex');
    let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
    let real:
      | Awaited<
          ReturnType<
            (typeof import('../scripts/acceptance/connected-coding-model.ts'))['openConnectedCodingModel']
          >
        >
      | undefined;
    let capacity = 32768;
    let candidateCalls = 0;
    const report = {
      passed: false,
      cleaned: false,
      model: '',
      candidateCalls: 0,
      providerCalls: [] as unknown[],
      results: [] as { version: string; digest: string }[]
    };
    const config = configSchema.parse({
      identity: { mode: 'local-default', localOrigin: 'http://127.0.0.1', cookieName },
      personal: {
        dataRoot: join(root, 'data'),
        externalAgents: {
          codex: null,
          claudeCode: null,
          opencode: null,
          zcode: null,
          workbuddy: null
        }
      },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    });
    const fetchImpl: typeof fetch = async (url, init) => {
      expect(new URL(String(url)).origin).toBe('https://creator.example');
      if (String(url).endsWith('/catalog'))
        return Response.json({
          accountId: remoteAccount,
          models: [
            {
              id: resourceId,
              modelId: real?.model.modelId ?? 'fixture-model',
              name: real?.model.name ?? 'Conversation model',
              providerName: 'Authorized connection',
              preferred: true,
              contextLength: capacity,
              maxOutputTokens: 4096,
              inferenceBudgetProtocol: 'single-inference-v1',
              source: { id: remoteTenant, name: 'Isolated resource owner', kind: 'organization' }
            }
          ]
        });
      expect(String(url)).toMatch(/\/conversation$/);
      const body = JSON.parse(String(init?.body));
      expect(body.resourceId).toBe(resourceId);
      expect(body.tools).toEqual([]);
      expect(body.instructions.join(' ')).toContain('JSON 对象');
      const prompt = JSON.parse(body.transcript[0].content);
      if (prompt.kind === 'Plugin') {
        expect(prompt.example.agent).toBeUndefined();
        candidateCalls++;
        return Response.json({
          response: {
            content: JSON.stringify({
              files: [
                {
                  path: 'keeco.yaml',
                  text: 'apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata:\n  name: connected-package\n  version: 1.0.0\nspec: {}\n'
                }
              ]
            })
          }
        });
      }
      const optimize = prompt.skill === 'Skill/optimize-skill';
      if (optimize)
        expect(prompt.files).toContainEqual(expect.objectContaining({ path: 'keeco.yaml' }));
      else expect(prompt.skill).toBe('Skill/create-skill');
      candidateCalls++;
      if (real) {
        const response = await fetch(real.baseUrl + '/chat/completions', {
          method: 'POST',
          signal: init?.signal ?? null,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${real.apiKey}` },
          body: JSON.stringify({
            model: real.model.modelId,
            stream: false,
            messages: [
              ...body.instructions.map((content: string) => ({ role: 'system', content })),
              ...body.transcript
            ]
          })
        });
        const result = await response.json();
        expect(response.status, result.error?.code ?? 'connected provider response').toBe(200);
        return Response.json({ response: { content: result.choices[0].message.content } });
      }
      return Response.json({
        response: {
          content: JSON.stringify({
            files: nativeCreationFiles({
              kind: 'Skill',
              id: 'fixture',
              key: 'connected-echo',
              name: 'Connected echo',
              version: optimize ? '1.0.1' : '1.0.0',
              definition: optimize ? 'Repeat the text, preserving spaces.' : 'Repeat the text.'
            })
          })
        }
      });
    };
    const options = {
      admissionRuns: true,
      hostKey: {
        id: 'isolated',
        state: async () => 'available' as const,
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      },
      outboundEnrollment: { fetchImpl }
    };
    try {
      if (process.env.KEECO_CREATOR_REAL_MODEL) {
        const { openConnectedCodingModel } =
          await import('../scripts/acceptance/connected-coding-model.js');
        real = await openConnectedCodingModel(
          acceptancePath(),
          process.env.KEECO_CREATOR_REAL_MODEL
        );
        report.model = real.model.name;
      }
      host = await startPersonalLocal(config, options);
      const login = await host.owners.bootstrap({
        ip: '127.0.0.1',
        userAgent: 'isolated-creator'
      });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `${cookieName}=${login.token}`
      };
      const call = async (method: 'GET' | 'POST', url: string, payload?: object, status = 200) => {
        const response = await host!.app.inject({
          method,
          url,
          headers,
          ...(payload ? { payload } : {})
        });
        expect(response.statusCode, response.body).toBe(status);
        return response.json();
      };
      const owner = login.owner;
      const db = host.runtime.context.sqliteDatabase;
      const sealer = new SecretsAccessOutboundSealer(host.secrets!);
      const links = openSqliteAccountConnections(db, sealer);
      const connection = await links.begin({
        ownerId: owner.ownerId,
        accountId: remoteAccount,
        deviceId: newEntityId(),
        baseUrl: 'https://creator.example',
        targetScope: `cloud:${remoteTenant}`
      });
      await links.suspend(connection, 'isolated-device-key');
      await links.activate(connection);
      const trust = await openSqliteDeviceTrustStore(db, { outboundSealer: sealer });
      await trust.recordOutboundCredential({
        targetScope: connection.targetScope,
        deviceKey: 'isolated-device-key',
        generation: 1,
        baseUrl: connection.baseUrl,
        targetTenantId: remoteTenant
      });
      const identifier =
        'connected/' +
        [connection.id, connection.deviceId!, remoteTenant, resourceId]
          .map(encodeURIComponent)
          .join('/');
      await call('POST', '/api/self/v1/models/default', { defaultModelId: identifier });
      const { sessionId } = await call(
        'POST',
        '/api/v1/sessions',
        {
          commandKey: 'connected-creation',
          title: 'Connected skill review'
        },
        201
      );
      const session = '/api/v1/keeco-creation/sessions/' + sessionId;
      const generate = (brief: string, baseId: string | null, status = 200) =>
        call('POST', session + '/candidates', { kind: 'Skill', brief, baseId }, status);
      const publish = (review: KeeCoCreationCandidate): Promise<KeeCoCreationRelease> =>
        call('POST', session + '/candidates/' + review.id + '/publish', { digest: review.digest });

      const unavailableAgent = await call(
        'POST',
        session + '/candidates',
        { kind: 'Agent', brief: 'Create an assistant using my connected model.', baseId: null },
        409
      );
      expect(unavailableAgent.error.message).toContain('本地模型');
      expect(candidateCalls).toBe(0);
      expect((await call('GET', session + '/candidate')).candidate).toBeNull();

      const plugin = await call('POST', session + '/candidates', {
        kind: 'Plugin',
        brief: 'Create an empty plugin package.',
        baseId: null
      });
      const unavailableMember = await call(
        'POST',
        session + '/candidates',
        {
          kind: 'Plugin',
          brief: 'Add an assistant to the package.',
          baseId: null,
          previousId: plugin.id,
          memberTarget: { mode: 'create', parentKey: 'Plugin/connected-package', kind: 'Agent' }
        },
        409
      );
      expect(unavailableMember.error.message).toContain('本地模型');
      expect(candidateCalls).toBe(1);
      expect((await call('GET', session + '/candidate')).candidate.id).toBe(plugin.id);

      const saved: KeeCoCreationCandidate = await generate(
        'Create connected-echo at version 1.0.0. The skill repeats supplied text.',
        null
      );
      expect(saved.release).toBeNull();
      expect(
        await host.runtime.context.personalLocalModelCatalog.catalog.listModels(owner.tenantId)
      ).toEqual([]);
      const release = await publish(saved);
      await host.close();
      host = await startPersonalLocal(config, options);
      expect((await call('GET', session + '/candidate')).candidate.release).toEqual(release);
      const improved: KeeCoCreationCandidate = await generate(
        'Set version 1.0.1, preserving the skill identity. Preserve whitespace in supplied text.',
        release.id
      );
      expect(improved.changes.map(({ path }) => path)).toContain('keeco.yaml');
      const released = await publish(improved);
      expect(released.resourceId).toBe(release.resourceId);
      expect(released.revisionId).not.toBe(release.revisionId);
      report.results = [saved, improved].map(({ version, digest }) => ({ version, digest }));
      expect(candidateCalls).toBeGreaterThanOrEqual(2);
      if (!real) expect(candidateCalls).toBe(3);
      const currentDb = host.runtime.context.sqliteDatabase;
      const currentSealer = new SecretsAccessOutboundSealer(host.secrets!);
      const currentLinks = openSqliteAccountConnections(currentDb, currentSealer);
      const connected = new LocalConnectedModels({
        links: currentLinks,
        credentials: await openSqliteDeviceTrustStore(currentDb, {
          outboundSealer: currentSealer
        }),
        actor: async () => ({
          tenantId: owner.tenantId,
          userId: owner.userId,
          ownerId: owner.ownerId
        }),
        fetchImpl
      });
      const adapter = connectedAuthoringModels(connected, undefined);
      const actor = { tenantId: owner.tenantId, userId: owner.userId, sessionId };
      const pin = await adapter.models.capture(actor, identifier);
      capacity++;
      await expect(adapter.models.resolve(actor, identifier, pin.revisionDigest)).rejects.toThrow(
        'creator_model_changed'
      );
      capacity--;
      await expect(
        adapter.models.capture({ ...actor, userId: newEntityId() }, identifier)
      ).rejects.toThrow();
      await currentLinks.finish(connection);
      await expect(adapter.models.resolve(actor, identifier, pin.revisionDigest)).rejects.toThrow();
      const before = candidateCalls;
      await generate('Try again without a current connection.', released.id, 409);
      expect(candidateCalls).toBe(before);
      expect((await call('GET', session + '/candidate')).candidate.release).toEqual(released);
      report.passed = true;
    } finally {
      report.candidateCalls = candidateCalls;
      report.providerCalls = real?.calls ?? [];
      await host?.close();
      await real?.close();
      await rm(root, { recursive: true, force: true });
      report.cleaned = true;
      if (process.env.KEECO_CREATOR_REAL_MODEL) {
        const evidence = resolve('.local/creator-connected-model');
        await mkdir(evidence, { recursive: true });
        await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2), {
          mode: 0o600
        });
      }
    }
  },
  process.env.KEECO_CREATOR_REAL_MODEL ? 240000 : 90000
);
