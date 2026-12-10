import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { agentAuthoringAssistResponseSchema } from '@keeco/contracts';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { SqliteDatabase } from '@keeco/storage';
import {
  InMemoryModelCatalogStore,
  ModelCatalogService,
  PersonalLocalModelAccessPolicy,
  ProviderCredentialResolver,
  ProviderProbe,
  type CatalogActor
} from '@keeco/model-gateway';
import {
  registerLocalAgentAuthoringAssistRoutes,
  type LocalAgentAuthoringAssistOptions
} from '../apps/api/src/local-agent-authoring-assist.js';
import { localModelGovernance } from '../apps/api/src/local-data-models.js';
import type { LocalActor } from '../apps/api/src/app-core.js';
import { openTestLocalOwner } from './helpers/local-owner.js';

/**
 * Personal-local assembly of ✦ AI 自动创建: the shared route must EXIST on the
 * desktop host and resolve suggestions through the local model authority —
 * SQLite catalog default or the owner's connected models — with the same
 * contract schema and re-checked authorization as the web assembly. Isolated
 * throwaway storage and loopback providers only.
 */

const ADMIN: CatalogActor = {
  tenantId: 't1',
  userId: 'admin-1',
  admin: true,
  managementScope: 'platform'
};

const OWNER = { tenantId: 't1', userId: 'u1', ownerId: 'owner-1' };

const SUGGESTION = {
  name: { zh: '报销助手', en: 'Expense helper' },
  instruction: '你是报销助手，回答报销制度问题。'
};

const suggestionJson = () => JSON.stringify(SUGGESTION);

interface Harness {
  app: FastifyInstance;
  db: SqliteDatabase;
  directory: string;
  wire: Server;
  wireRequests: Record<string, unknown>[];
  connectedCalls: {
    instruction: string;
    prompt: string;
    responseFormat?: 'json_object';
    beforeDispatched: boolean;
  }[];
  setCurrentOwner(actor: LocalActor | null): void;
  setLapseOnDispatch(lapse: boolean): void;
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        })
    )
  );
});

async function openHarness(options: {
  catalogDefaultAvailable: boolean;
  connectedDefault?: string;
}): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-local-authoring-assist-'));
  const db = await SqliteDatabase.open(join(directory, 'state.sqlite'));
  // Real isolated identity schema: the usage/budget stores backfill billing
  // subjects from the account-membership table at open time.
  const owners = await openTestLocalOwner(db);
  await owners.bootstrap({ ip: null, userAgent: null });
  const catalog = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const policy = new PersonalLocalModelAccessPolicy(catalog, async (principal) => [principal]);
  const modelService = new ModelCatalogService(
    catalog,
    credentials,
    new ProviderProbe({ store: catalog, credentials }),
    policy
  );

  const wireRequests: Record<string, unknown>[] = [];
  const wire = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += chunk));
    request.on('end', () => {
      wireRequests.push(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: suggestionJson() }, finish_reason: null }]
        })}\n\n`
      );
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        })}\n\n`
      );
      response.write('data: [DONE]\n\n');
      response.end();
    });
  });
  servers.push(wire);
  await new Promise<void>((resolve) => wire.listen(0, '127.0.0.1', resolve));
  const address = wire.address();
  if (!address || typeof address === 'string') throw new Error('loopback wire failed to bind');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  if (options.catalogDefaultAvailable) {
    const provider = await modelService.createProvider(ADMIN, {
      providerKey: 'loopback-assist',
      name: 'Loopback',
      baseUrl,
      apiKey: 'sk-loopback',
      rpmLimit: null,
      tpmLimit: null
    });
    await modelService.createModel(ADMIN, {
      providerId: provider.id,
      modelId: 'gpt-assist',
      legacyModelIds: [],
      upstreamModelId: 'gpt-assist-upstream',
      name: 'Loopback Assist',
      protocol: 'openai.chat'
    });
  }

  let currentOwner: LocalActor | null = OWNER;
  let lapseOnDispatch = false;
  const connectedCalls: Harness['connectedCalls'] = [];
  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (request) => {
    request.localActor = currentOwner ? { ...currentOwner } : null;
  });
  const assistOptions: LocalAgentAuthoringAssistOptions = {
    catalog,
    modelService,
    connectedModels: {
      defaultView: async (actor) => {
        const local = await modelService.defaultPreferenceView(actor);
        if (local.available || options.connectedDefault === undefined) return local;
        return {
          defaultModelId: local.defaultModelId,
          effectiveModelId: options.connectedDefault,
          displayName: 'Connected Default',
          available: true
        };
      },
      completeText: async (principal, identifier, input) => {
        connectedCalls.push({
          instruction: input.instruction,
          prompt: input.prompt,
          ...(input.responseFormat ? { responseFormat: input.responseFormat } : {}),
          beforeDispatched: false
        });
        // The route re-checks authorization immediately before dispatch; a
        // harness flag simulates the owner identity lapsing in that window.
        if (lapseOnDispatch) currentOwner = null;
        await input.beforeDispatch?.();
        connectedCalls[connectedCalls.length - 1]!.beforeDispatched = true;
        expect(principal).toMatchObject({ tenantId: 't1', userId: 'u1' });
        expect(identifier).toBe(options.connectedDefault);
        return suggestionJson();
      }
    },
    modelGovernance: await localModelGovernance(db),
    credentials,
    resolveCurrentActor: async () => currentOwner
  };
  registerLocalAgentAuthoringAssistRoutes(app, assistOptions);
  return {
    app,
    db,
    directory,
    wire,
    wireRequests,
    connectedCalls,
    setCurrentOwner: (actor: LocalActor | null) => (currentOwner = actor),
    setLapseOnDispatch: (lapse: boolean) => (lapseOnDispatch = lapse)
  };
}

describe('POST /api/v1/agents/authoring-assist on the personal-local assembly', () => {
  const post = (app: FastifyInstance) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/agents/authoring-assist',
      payload: { description: '创建一个报销助手，回答公司报销制度问题。' }
    });

  it('mounts the route and answers suggestions through the local catalog default model', async () => {
    const harness = await openHarness({ catalogDefaultAvailable: true });
    try {
      const response = await post(harness.app);
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(agentAuthoringAssistResponseSchema.parse(body)).toEqual(body);
      expect(body.suggestions.name).toEqual(SUGGESTION.name);
      expect(body.receipt.modelCalls).toBe(1);
      expect(body.receipt.usage).toMatchObject({ usageComplete: true });
      expect(harness.wireRequests).toHaveLength(1);
      expect(harness.wireRequests[0]!['stream']).toBe(true);
      expect(JSON.stringify(harness.wireRequests[0])).toContain('response_format');
    } finally {
      await harness.app.close();
      await harness.db.close();
      harness.wire.closeAllConnections?.();
      await harness.wire.close();
      await rm(harness.directory, { recursive: true, force: true });
    }
  });

  it('falls back to the owner default connected model without a catalog default', async () => {
    const harness = await openHarness({
      catalogDefaultAvailable: false,
      connectedDefault: 'connected/main'
    });
    try {
      const response = await post(harness.app);
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(agentAuthoringAssistResponseSchema.parse(body)).toEqual(body);
      expect(body.suggestions.instruction).toBe(SUGGESTION.instruction);
      expect(harness.wireRequests).toHaveLength(0);
      expect(harness.connectedCalls).toHaveLength(1);
      // responseFormat rides only with a declared ingress protocol; the
      // connected transport relies on the instructions' pure-JSON contract.
      expect(harness.connectedCalls[0]!.instruction).toContain('不得编造模型 ID');
      const prompt = JSON.parse(harness.connectedCalls[0]!.prompt) as { description?: string };
      expect(prompt.description).toContain('报销助手');
      expect(harness.connectedCalls[0]!.beforeDispatched).toBe(true);
    } finally {
      await harness.app.close();
      await harness.db.close();
      harness.wire.closeAllConnections?.();
      await harness.wire.close();
      await rm(harness.directory, { recursive: true, force: true });
    }
  });

  it('answers 503 with guidance when neither catalog nor connected default exists', async () => {
    const harness = await openHarness({ catalogDefaultAvailable: false });
    try {
      const response = await post(harness.app);
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({
        error: { code: 'authoring_assist_no_default_model' }
      });
      expect(harness.wireRequests).toHaveLength(0);
      expect(harness.connectedCalls).toHaveLength(0);
    } finally {
      await harness.app.close();
      await harness.db.close();
      harness.wire.closeAllConnections?.();
      await harness.wire.close();
      await rm(harness.directory, { recursive: true, force: true });
    }
  });

  it('requires the live local owner session (401 without one)', async () => {
    const harness = await openHarness({ catalogDefaultAvailable: true });
    try {
      harness.setCurrentOwner(null);
      const response = await post(harness.app);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: { code: 'authentication_required' } });
    } finally {
      await harness.app.close();
      await harness.db.close();
      harness.wire.closeAllConnections?.();
      await harness.wire.close();
      await rm(harness.directory, { recursive: true, force: true });
    }
  });

  it('aborts as a failure when the owner identity lapses before dispatch', async () => {
    const harness = await openHarness({
      catalogDefaultAvailable: false,
      connectedDefault: 'connected/main'
    });
    try {
      harness.setLapseOnDispatch(true);
      const response = await post(harness.app);
      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({ error: { code: 'authoring_assist_failed' } });
      expect(response.json().error.message).toContain('当前会话已不可使用 AI 自动创建');
    } finally {
      await harness.app.close();
      await harness.db.close();
      harness.wire.closeAllConnections?.();
      await harness.wire.close();
      await rm(harness.directory, { recursive: true, force: true });
    }
  });
});
