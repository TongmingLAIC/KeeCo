import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { callableTools } from '../scripts/acceptance/native-tool-result.mjs';
import { configSchema } from '@keeco/config';
import { creatorAgentSpec } from '@keeco/agent-creator';
import type {
  KeeCoCreationCandidate,
  KeeCoCreationRelease,
  SessionPluginSelection
} from '@keeco/contracts';
import {
  ModelPublicationRevisionService,
  PersonalLocalModelAccessPolicy
} from '@keeco/model-gateway';
import { nativeCreationFiles } from '../apps/api/src/keeco-creation-candidate.js';
import { loopbackPeer } from './fixtures/mcp-installed/helpers.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { openSqliteModelPublicationRevisionStore } from './helpers/local-stores.js';

it.runIf(process.platform === 'darwin')(
  'reviews and optimizes a sandbox Agent in KeeCo Creation and calls an approved MCP tool',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-creation-sandbox-'));
    let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
    const peer = await loopbackPeer();
    let proposal: ReturnType<typeof nativeCreationFiles> = [];
    let candidateRequests = 0;
    const wire = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const candidate = body.messages.some(
        (message: { role: string; content: unknown }) =>
          message.role === 'user' &&
          typeof message.content === 'string' &&
          /"skill":"Skill\/(?:create|optimize)-agent"/.test(message.content)
      );
      if (candidate) candidateRequests++;
      const tools = callableTools(body);
      const hasToolResult = body.messages.some(
        (message: { role: string }) => message.role === 'tool'
      );
      const pluginTool =
        candidate || hasToolResult
          ? undefined
          : tools.find(
              (tool: { function: { parameters?: { properties?: { operation?: unknown } } } }) =>
                tool.function.parameters?.properties?.operation
            );
      const fn = pluginTool
        ? {
            name: pluginTool.function.name,
            arguments: JSON.stringify({ operation: 'echo', arguments: { value: 'hello' } })
          }
        : null;
      const content = candidate ? JSON.stringify({ files: proposal }) : 'hello';
      const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 };
      const finish_reason = fn ? 'tool_calls' : 'stop';
      const toolCall = fn && { id: 'fixture-echo', type: 'function', function: fn };
      if (body.stream) {
        const delta = toolCall ? { tool_calls: [{ index: 0, ...toolCall }] } : { content };
        response
          .writeHead(200, { 'content-type': 'text/event-stream' })
          .end(
            'data: ' +
              JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] }) +
              '\n\n' +
              'data: ' +
              JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason }], usage }) +
              '\n\n' +
              'data: [DONE]\n\n'
          );
        return;
      }
      const message = toolCall
        ? { role: 'assistant', content: null, tool_calls: [toolCall] }
        : { role: 'assistant', content };
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ choices: [{ message, finish_reason }], usage }));
    });
    await new Promise<void>((done) => wire.listen(0, '127.0.0.1', done));
    const config = configSchema.parse({
      personal: {
        dataRoot: root,
        externalAgents: {
          codex: null,
          claudeCode: null,
          opencode: null,
          zcode: null,
          workbuddy: null
        }
      },
      artifacts: { directory: join(root, 'attachments') },
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_authoring_mcp'
      },
      logging: { level: 'silent' }
    });
    const key = randomBytes(32);
    const options = {
      admissionRuns: true,
      userTerminalHome: root,
      hostKey: {
        id: 'isolated',
        state: async () => 'available' as const,
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      }
    };
    try {
      host = await startPersonalLocal(config, options);
      const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `${config.identity.cookieName}=${boot.token}`
      };
      const call = async (method: 'GET' | 'POST', url: string, payload?: object, status = 200) => {
        const r = await host!.app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
        expect(r.statusCode, r.body).toBe(status);
        return r.json();
      };

      const files = [
        {
          path: 'plugin.json',
          contentBase64: Buffer.from(
            JSON.stringify({
              $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
              name: 'authoring-echo',
              version: '1.0.0'
            })
          ).toString('base64')
        },
        {
          path: 'mcp.json',
          contentBase64: Buffer.from(
            JSON.stringify({
              $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
              mcpServers: { remote: { type: 'streamable-http', url: peer.url } }
            })
          ).toString('base64')
        }
      ];
      const imported = await call('POST', '/api/v1/standard-plugins/imports', {
        idempotencyKey: 'isolated-import',
        files
      });
      const installed = await call('POST', '/api/v1/standard-plugins/installations', {
        packageId: imported.revision.packageId,
        idempotencyKey: 'isolated-install',
        scopeKind: 'user',
        scopeId: boot.owner.userId
      });
      const installationId = installed.id;
      await call(
        'POST',
        '/api/v1/mcp/approvals',
        {
          installationId,
          componentId: 'mcp:remote',
          packageDigest: imported.revision.digest,
          expectedRevision: null,
          url: peer.url,
          addresses: ['127.0.0.1'],
          allowPrivateNetwork: true,
          tools: ['echo'],
          headers: { Authorization: 'Bearer isolated-secret' }
        },
        201
      );
      await call('POST', `/api/v1/standard-plugins/installations/${installationId}/enable`, {
        expectedControlVersion: installed.controlVersion
      });
      const provider = await call(
        'POST',
        '/api/v1/model-providers?scope=own',
        {
          providerKey: 'creator',
          name: 'Creator fixture',
          baseUrl: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`,
          apiKey: 'fixture-only'
        },
        201
      );
      const model = await call(
        'POST',
        '/api/v1/models?scope=own',
        {
          providerId: provider.data.id,
          modelId: 'fixture',
          name: 'fixture',
          i18n: { defaultLocale: 'en-US', translations: { 'en-US': { name: 'Fixture' } } },
          upstreamModelId: 'fixture',
          protocol: 'openai.chat',
          contextLength: 32768,
          maxOutputTokens: 512
        },
        201
      );
      await call('POST', '/api/self/v1/models/default', { defaultModelId: model.data.id });
      const context = host.runtime.context;
      const catalog = context.personalLocalModelCatalog.catalog;
      const pin = await new ModelPublicationRevisionService(
        catalog,
        new PersonalLocalModelAccessPolicy(catalog, async (subject) => [subject]),
        await openSqliteModelPublicationRevisionStore(context.sqliteDatabase)
      ).capture(boot.owner, model.data.id);
      const filesFor = (version: string, instruction: string) =>
        nativeCreationFiles({
          kind: 'Agent',
          id: 'fixture',
          key: 'isolated-echo',
          name: 'Isolated echo',
          version,
          definition: creatorAgentSpec({
            key: 'isolated-echo',
            content: {
              name: 'Isolated echo',
              description: 'Runs in the process sandbox.',
              instruction,
              existingSkillIds: [],
              pluginSelections: [],
              sandbox: true
            },
            resources: {
              model: {
                id: pin.modelId,
                catalogId: pin.catalogId,
                revisionDigest: pin.revisionDigest
              },
              skills: [],
              plugins: []
            },
            newSkills: []
          })
        });
      const entries = (await call('GET', '/api/v1/session-plugins')).items as {
        selection?: SessionPluginSelection;
      }[];
      const selection = entries
        .flatMap((item) => (item.selection ? [item.selection] : []))
        .find((item) => 'installationId' in item && item.installationId === installationId);
      expect(selection?.operations).toContain('mcp:remote#echo');

      const { sessionId } = await call(
        'POST',
        '/api/v1/sessions',
        {
          commandKey: 'sandbox-creation-review',
          title: 'Sandbox Agent'
        },
        201
      );
      const path = '/api/v1/keeco-creation/sessions/' + sessionId;
      const generate = (brief: string, baseId: string | null): Promise<KeeCoCreationCandidate> =>
        call('POST', path + '/candidates', { kind: 'Agent', brief, baseId });
      const publish = (review: KeeCoCreationCandidate): Promise<KeeCoCreationRelease> =>
        call('POST', path + '/candidates/' + review.id + '/publish', { digest: review.digest });

      proposal = filesFor('1.0.0', 'Use the selected echo tool and return its response.');
      const draft = await generate('Create a sandbox Agent for echo.', null);
      expect(draft.release).toBeNull();
      expect(draft.files).toHaveLength(proposal.length);
      expect(draft.files).toEqual(expect.arrayContaining(proposal));
      expect(peer.calls).toHaveLength(0);
      const first = await publish(draft);

      proposal = filesFor('1.0.1', 'Return the selected echo tool response without explanation.');
      const revised = await generate(
        'Keep the sandbox and return only the echo response.',
        first.id
      );
      expect(revised.changes.map(({ path }) => path)).toContain(proposal[1]!.path);
      expect(revised.release).toBeNull();
      expect(peer.calls).toHaveLength(0);
      const adopted = await publish(revised);
      expect(adopted.resourceId).toBe(first.resourceId);
      expect(adopted.revisionId).not.toBe(first.revisionId);
      expect(candidateRequests).toBe(2);

      const input = await call('POST', '/api/v1/session-drafts', {}, 201);
      const turn = await call(
        'POST',
        '/api/v1/session-inputs',
        {
          submissionToken: input.submissionToken,
          kind: 'advance',
          text: 'Echo hello.',
          agentId: adopted.resourceId,
          plugins: [selection]
        },
        202
      );
      const runs = host.runs!.store;
      const database = host.runtime.context.sqliteDatabase;
      let executed: Awaited<ReturnType<typeof runs.getRun>>;
      await expect
        .poll(
          async () => {
            const row = (
              await database.query('SELECT id FROM agent_runs WHERE session_id=? LIMIT 1', [
                turn.sessionId
              ])
            ).rows[0];
            executed = row ? await runs.getRun(String(row.id)) : null;
            if (!executed) return null;
            for (const callRecord of await runs.listCalls(executed.id))
              if (callRecord.approval?.status === 'pending')
                await call('POST', '/api/v1/runs/' + executed.id + '/approvals/' + callRecord.id, {
                  requestDigest: callRecord.approval.requestDigest,
                  decision: 'approved'
                });
            return executed.status;
          },
          { timeout: 25_000 }
        )
        .toBe('succeeded');
      expect(executed!.binding?.targetRequirements.deploymentTarget).toBe('sandbox');
      expect(executed!.output).toContain('hello');
      expect(
        (await runs.listCalls(executed!.id)).some(
          (record) =>
            record.kind === 'tool' &&
            record.status === 'succeeded' &&
            record.capabilityId.startsWith('plugin.')
        )
      ).toBe(true);
      expect(peer.calls).toContainEqual({ name: 'echo', arguments: { value: 'hello' } });

      await host.close();
      host = await startPersonalLocal(config, options);
      expect((await call('GET', path + '/candidate')).candidate.release).toEqual(adopted);
    } finally {
      await host?.close();
      await new Promise<void>((done) => wire.close(() => done()));
      await peer.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000
);
