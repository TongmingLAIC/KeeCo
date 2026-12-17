import { filesNativeModelFixture } from './helpers/files-native-model.js';
import { createPersonalLocalModelClient } from '@keeco/execution-plane';
import { DeviceModelRequestTooLargeError, deviceModelConversationSchema } from '@keeco/contracts';
import { ProviderCredentialResolver } from '@keeco/model-gateway';
import { expect, it, vi } from 'vitest';
import { MemoryBudgetReservations, QuotaGuard, InMemoryRateWindow } from '@keeco/quota';
import { newEntityId } from '@keeco/ids';
import { modelSemanticDigest, type ModelClient, type ModelAuthority } from '@keeco/agent-runtime';
import { InMemoryModelCatalogStore } from '@keeco/model-gateway';
import { LocalConnectedModels } from '../apps/api/src/local-connected-models.js';
import type { AccountConnection } from '@keeco/identity';
import { connectedAuthoringModels } from '../apps/api/src/local-authoring-models.js';

function world(
  sourceKind: 'organization' | 'personal' = 'organization',
  budgetProtocol?: string,
  reasoningReplayProtocol?: string,
  identity?: { tenantId: string; userId: string; ownerId: string }
) {
  const principal = identity
    ? { tenantId: identity.tenantId, userId: identity.userId }
    : { tenantId: 'personal-tenant', userId: 'local-user' };
  let connection: AccountConnection = {
    id: 'connection',
    ownerId: identity?.ownerId ?? 'local-account',
    accountId: 'remote-account',
    deviceId: 'device',
    baseUrl: 'https://enterprise.example',
    targetScope: 'scope',
    state: 'connected'
  };
  const calls: { action: string; body: Record<string, unknown> }[] = [];
  let revoked = false;
  let onConversation = () => {};
  let conversationResponse: (() => Response | Promise<Response>) | undefined;
  let credentialHook = async () => {};
  const fetchImpl: typeof fetch = vi.fn(async (url, options) => {
    const action = String(url).split('/').at(-1)!;
    const body = JSON.parse(String(options?.body));
    calls.push({ action, body });
    if (revoked) return new Response('{}', { status: 401 });
    if (action === 'catalog')
      return Response.json({
        accountId: 'remote-account',
        models: [
          {
            id: 'model',
            modelId: 'glm',
            name: 'Enterprise model',
            i18n: { defaultLocale: 'en', translations: { 'zh-CN': { name: '企业模型' } } },
            providerName: 'Provider',
            providerId: 'actual-provider',
            preferred: true,
            contextLength: 40,
            maxOutputTokens: 20,
            ...(budgetProtocol ? { inferenceBudgetProtocol: budgetProtocol } : {}),
            ...(reasoningReplayProtocol ? { reasoningReplayProtocol } : {}),
            source: { id: 'enterprise', name: 'Test enterprise', kind: sourceKind }
          }
        ]
      });
    onConversation();
    if (conversationResponse) return conversationResponse();
    return Response.json({
      response: {
        content: 'blue',
        toolCalls: [],
        usage: { promptTokens: 10, completionTokens: 1, totalTokens: 11 }
      }
    });
  });
  const service = new LocalConnectedModels({
    actor: async () => ({ ...principal, ownerId: identity?.ownerId ?? 'local-account' }),
    links: {
      list: async () => [connection],
      finish: async () => {
        connection = { ...connection, state: 'revoked' };
      }
    },
    credentials: {
      outboundCredentialOf: async () => {
        await credentialHook();
        return {
          kind: 'ok',
          targetScope: 'scope',
          deviceKey: 'private-device-key',
          generation: 1,
          expiresAt: null,
          baseUrl: connection.baseUrl + '/',
          targetTenantId: 'enterprise',
          learnedAt: 0,
          updatedAt: 0
        } as const;
      }
    },
    fetchImpl
  });
  const local: ModelClient = {
    id: 'local',
    generate: vi.fn(async () => ({ content: 'local', toolCalls: [] }))
  };
  const localAuthority: ModelAuthority = {
    defaultIdentifier: async () => null,
    resolveAuthorized: vi.fn()
  };
  return {
    principal,
    service,
    calls,
    local,
    localAuthority,
    fetchImpl,
    onCredential: (hook: () => Promise<void>) => {
      credentialHook = hook;
    },
    respond: (response: () => Response | Promise<Response>) => {
      conversationResponse = response;
    },
    revoke: () => {
      revoked = true;
    },
    reconnect: () => {
      connection = { ...connection, deviceId: 'new-device' };
    },
    suspendDuringCall: () => {
      onConversation = () => {
        connection = { ...connection, state: 'revocation_pending' };
      };
    }
  };
}
async function requestOf(w: ReturnType<typeof world>) {
  const identifier = (await w.service.list(w.principal))[0]!.identifier;
  const authority = w.service.authority(w.localAuthority, new InMemoryModelCatalogStore());
  const model = await authority.resolveAuthorized(w.principal, identifier);
  return {
    transcript: [
      { role: 'user' as const, content: 'My word is blue' },
      { role: 'assistant' as const, content: 'Noted' },
      { role: 'user' as const, content: 'Repeat my word' }
    ],
    tools: [],
    invocation: {
      tool: null,
      runId: 'run',
      callId: 'call',
      attemptId: 'attempt',
      generation: 1,
      bindingDigest: 'binding',
      principal: {
        tenantId: w.principal.tenantId,
        workspaceId: 'local',
        subjectId: w.principal.userId,
        subjectKind: 'user' as const,
        source: 'trusted-local' as const
      },
      modelIdentifier: identifier,
      modelCatalogId: null,
      modelSemanticDigest: modelSemanticDigest({ identifier, ...model }),
      agentReleaseId: null
    }
  };
}

it('reports the device transport ceiling as planning capacity', async () => {
  const w = world();
  const identifier = (await w.service.list(w.principal))[0]!.identifier;
  expect(await w.service.capacity(w.principal, identifier)).toMatchObject({
    protocol: 'keeco.device-model',
    contextWindowTokens: 40,
    maxOutputTokens: 20,
    assistantReasoning: 'omit',
    maxRequestBytes: 1_048_576
  });
  w.revoke();
  await expect(w.service.capacity(w.principal, identifier)).rejects.toThrow();
});

it('runs session maintenance inference under the sealed identity and types a size refusal', async () => {
  const w = world();
  const request = await requestOf(w);
  const { modelIdentifier, modelSemanticDigest: fingerprint } = request.invocation;
  const generate = { transcript: request.transcript, tools: [] };
  const budget = {
    maxInputTokens: 40,
    maxOutputTokens: 20,
    inputAccounting: 'capacity-reservation' as const
  };
  // This peer cannot enforce the host's cost cap; the request goes without it.
  expect(
    await w.service.generateMaintenance(w.principal, modelIdentifier, fingerprint, {
      ...generate,
      callBudget: budget
    })
  ).toMatchObject({ content: 'blue', modelFingerprint: fingerprint });
  expect(w.calls.at(-1)!.body).not.toHaveProperty('inferenceBudget');
  await expect(
    w.service.generateMaintenance(w.principal, modelIdentifier, 'stale-fingerprint', generate)
  ).rejects.toThrow('企业模型授权已变化');
  w.respond(() => new Response('{}', { status: 413 }));
  await expect(
    w.service.generateMaintenance(w.principal, modelIdentifier, fingerprint, generate)
  ).rejects.toBeInstanceOf(DeviceModelRequestTooLargeError);
});

// These deterministic wire tests verify authorization/retry accounting only;
// they are not model-behavior acceptance or evidence of provider recovery.
it('returns a terminal timeout once and revalidates an explicit caller attempt', async () => {
  const w = world();
  const request = await requestOf(w);
  w.respond(() => Response.json({ error: { code: 'provider_timeout' } }, { status: 504 }));
  const guard = vi.fn(async () => {});
  const client = w.service.client(w.local);
  await expect(client.generate({ ...request, beforeDispatch: guard })).rejects.toMatchObject({
    code: 'provider_timeout'
  });
  expect(w.calls.filter((call) => call.action === 'conversation')).toHaveLength(1);
  const checked = guard.mock.calls.length;
  await expect(client.generate({ ...request, beforeDispatch: guard })).rejects.toMatchObject({
    code: 'provider_timeout'
  });
  const calls = w.calls.filter((call) => call.action === 'conversation');
  expect(calls).toHaveLength(2);
  expect(calls[1]!.body).toEqual(calls[0]!.body);
  expect(guard.mock.calls.length).toBeGreaterThan(checked);
});

it('an explicit caller attempt after terminal timeout cannot exceed the goal reservation', async () => {
  const w = world('organization', 'single-inference-v1');
  const request = await requestOf(w);
  const reservations = new MemoryBudgetReservations();
  const goalId = newEntityId();
  w.respond(() => Response.json({ error: { code: 'provider_timeout' } }, { status: 504 }));
  const client = w.service.client(w.local, {
    quotaGuard: new QuotaGuard({ reservations, forTenant: () => new InMemoryRateWindow() }),
    usageMeter: null,
    traceSink: null,
    goalBudget: async () => ({ tenantId: w.principal.tenantId, goalId, maxTokens: 100 })
  });
  await expect(client.generate(request)).rejects.toMatchObject({ code: 'provider_timeout' });
  await expect(client.generate(request)).rejects.toMatchObject({
    code: 'goal_token_budget_exhausted'
  });
  expect(w.calls.filter((call) => call.action === 'conversation')).toHaveLength(1);
});

it('cancellation after terminal timeout prevents an explicit subsequent inference', async () => {
  const w = world();
  const request = await requestOf(w);
  const controller = new AbortController();
  w.respond(() => Response.json({ error: { code: 'provider_timeout' } }, { status: 504 }));
  const client = w.service.client(w.local);
  await expect(client.generate({ ...request, signal: controller.signal })).rejects.toMatchObject({
    code: 'provider_timeout'
  });
  controller.abort();
  await expect(client.generate({ ...request, signal: controller.signal })).rejects.toMatchObject({
    code: 'provider_cancelled'
  });
  expect(w.calls.filter((call) => call.action === 'conversation')).toHaveLength(1);
});

it('does not replay an interrupted transport with an unknown remote outcome', async () => {
  const w = world();
  const request = await requestOf(w);
  w.respond(() => new Response('', { headers: { 'content-type': 'application/x-ndjson' } }));
  await expect(w.service.client(w.local).generate({ ...request, stream: true })).rejects.toThrow(
    'provider_stream_interrupted'
  );
  expect(w.calls.filter((call) => call.action === 'conversation')).toHaveLength(1);
});

it('leaves a native Session’s summary available when the connected stream is interrupted', async () => {
  const w = world();
  const request = await requestOf(w);
  const delta = { reasoningSummary: '先核对条件。' };
  const onDelta = vi.fn();
  w.respond(
    () =>
      new Response(`${JSON.stringify({ type: 'delta', delta })}\n`, {
        headers: { 'content-type': 'application/x-ndjson' }
      })
  );
  await expect(
    w.service.client(w.local).generate({
      ...request,
      stream: true,
      streamToolDeclarations: true,
      onDelta
    })
  ).rejects.toThrow('provider_stream_interrupted');
  expect(onDelta.mock.calls).toEqual([[delta]]);
  expect(w.calls.filter((call) => call.action === 'conversation')).toHaveLength(1);
});

it('an explicit caller attempt after terminal timeout rechecks revoked connection authority', async () => {
  const w = world();
  const request = await requestOf(w);
  w.respond(() => {
    w.revoke();
    return Response.json({ error: { code: 'provider_timeout' } }, { status: 504 });
  });
  const client = w.service.client(w.local);
  await expect(client.generate(request)).rejects.toMatchObject({ code: 'provider_timeout' });
  expect(w.calls.filter((call) => call.action === 'conversation')).toHaveLength(1);
  await expect(client.generate(request)).rejects.toThrow();
  expect(w.calls.filter((call) => call.action === 'conversation')).toHaveLength(1);
});

it('uses the same live connected-resource authority for background title completion', async () => {
  const w = world();
  const identifier = (await w.service.list(w.principal))[0]!.identifier;
  const input = {
    instruction: 'Name this conversation',
    prompt: '季度复盘',
    signal: new AbortController().signal
  };
  expect(await w.service.completeText(w.principal, identifier, input)).toBe('blue');
  expect(w.calls.find((call) => call.action === 'conversation')?.body).toMatchObject({
    tenantId: 'enterprise',
    resourceId: 'model',
    tools: [],
    instructions: [input.instruction],
    transcript: [{ role: 'user', content: input.prompt }]
  });
  expect(w.local.generate).not.toHaveBeenCalled();
  const count = w.calls.filter((call) => call.action === 'conversation').length;
  w.revoke();
  await expect(w.service.completeText(w.principal, identifier, input)).rejects.toThrow();
  expect(w.calls.filter((call) => call.action === 'conversation')).toHaveLength(count);
});
it('revalidates meeting access immediately before dispatch and respects cancellation', async () => {
  const w = world();
  const identifier = (await w.service.list(w.principal))[0]!.identifier;
  const abort = new AbortController();
  const input = { instruction: '', prompt: '会议整理', signal: abort.signal };
  const denied = vi.fn(async () => {
    throw new Error('meeting access revoked');
  });
  await expect(
    w.service.completeText(w.principal, identifier, {
      ...input,
      beforeDispatch: denied
    })
  ).rejects.toThrow('meeting access revoked');
  expect(denied).toHaveBeenCalledOnce();
  expect(w.calls.filter((call) => call.action === 'conversation')).toHaveLength(0);
  await expect(
    w.service.completeText(w.principal, identifier, {
      ...input,
      beforeDispatch: async () => {
        abort.abort();
      }
    })
  ).rejects.toThrow();
  expect(w.calls.filter((call) => call.action === 'conversation')).toHaveLength(0);
});
it.each(['organization', 'personal'] as const)(
  'uses the actual %s resource source for model and provider marks',
  async (kind) => {
    const w = world(kind);
    expect((await w.service.views(w.principal))[0]).toMatchObject({
      enterpriseProvided: kind === 'organization',
      modelOrigin: kind === 'organization' ? 'cloud-enterprise' : 'cloud-personal',
      modelAccessSource: kind === 'organization' ? 'enterprise' : 'account-authorized',
      providerId: 'actual-provider',
      maxOutputTokens: 20,
      contextLength: 40,
      name: 'Enterprise model',
      i18n: { defaultLocale: 'en', translations: { 'zh-CN': { name: '企业模型' } } },
      providerName: 'Provider'
    });
    const identifier = (await w.service.list(w.principal))[0]!.identifier;
    expect(
      await w.service
        .authority(w.localAuthority, new InMemoryModelCatalogStore())
        .resolveAuthorized(w.principal, identifier)
    ).toMatchObject({
      enterpriseProvided: kind === 'organization',
      modelOrigin: kind === 'organization' ? 'cloud-enterprise' : 'cloud-personal'
    });
  }
);
it('uses normal multi-turn messages, validates context before dispatch, and never sends local identity or credentials in the body', async () => {
  const w = world();
  const request = await requestOf(w);
  const guard = vi.fn(async () => {});
  expect(
    await w.service.client(w.local).generate({ ...request, beforeDispatch: guard })
  ).toMatchObject({ content: 'blue', usage: { totalTokens: 11 } });
  expect(guard).toHaveBeenCalledTimes(2);
  expect(w.calls.find((call) => call.action === 'conversation')!.body).toEqual({
    tenantId: 'enterprise',
    resourceId: 'model',
    transcript: request.transcript,
    tools: [],
    instructions: []
  });
  expect(w.local.generate).not.toHaveBeenCalled();
});
it('preserves local execution and rejects another local principal', async () => {
  const w = world();
  expect((await w.service.client(w.local).generate({ transcript: [], tools: [] })).content).toBe(
    'local'
  );
  await expect(w.service.list({ ...w.principal, userId: 'other' })).rejects.toThrow();
});

it.each([undefined, 'assistant-reasoning-v1'])(
  'negotiates assistant reasoning replay with the peer (%s)',
  async (protocol) => {
    const w = world('organization', undefined, protocol);
    const base = await requestOf(w);
    const reasoning = 'Exact provider continuity\n  😀';
    const transcript = base.transcript.map((message) =>
      message.role === 'assistant' ? { ...message, reasoning } : message
    );
    w.respond(() =>
      Response.json({
        response: { content: 'visible', reasoning: 'next private block', toolCalls: [] }
      })
    );
    const response = await w.service.client(w.local).generate({ ...base, transcript });
    expect(response).toMatchObject({ content: 'visible', reasoning: 'next private block' });
    const sent = (
      w.calls.find((call) => call.action === 'conversation')!.body.transcript as Record<
        string,
        unknown
      >[]
    )[1]!;
    expect(sent.content).toBe('Noted');
    if (protocol) expect(sent.reasoning).toBe(reasoning);
    else expect(sent).not.toHaveProperty('reasoning'); // Explicit old-peer compatibility.
    expect(transcript[1]).toHaveProperty('reasoning', reasoning);
  }
);
it.each(['remote', 'reconnect', 'in-flight', 'context'] as const)(
  'refuses %s revocation/drift without fallback',
  async (kind) => {
    const w = world();
    const request = await requestOf(w);
    if (kind === 'remote') w.revoke();
    if (kind === 'reconnect') w.reconnect();
    if (kind === 'in-flight') w.suspendDuringCall();
    await expect(
      w.service.client(w.local).generate({
        ...request,
        ...(kind === 'context'
          ? {
              beforeDispatch: async () => {
                throw Error('context revoked');
              }
            }
          : {})
      })
    ).rejects.toThrow();
    expect(w.calls.filter((call) => call.action === 'conversation')).toHaveLength(
      kind === 'in-flight' ? 1 : 0
    );
    expect(w.local.generate).not.toHaveBeenCalled();
  }
);
it('never replaces an explicitly saved or configured local default with an enterprise model', async () => {
  const w = world();
  const store = new InMemoryModelCatalogStore();
  const authority = w.service.authority(w.localAuthority, store);
  expect(await authority.defaultIdentifier(w.principal)).toContain('connected/');
  await store.setCatalogDefault(
    w.principal.tenantId,
    'unavailable-local-model',
    w.principal.userId
  );
  expect(await authority.defaultIdentifier(w.principal)).toBeNull();
  const explicit = w.service.authority(
    { ...w.localAuthority, defaultIdentifier: async () => 'saved-local-model' },
    store
  );
  expect(await explicit.defaultIdentifier(w.principal)).toBe('saved-local-model');
});

it('streams a connected conversation with more than 200 messages and preserves its tool history', async () => {
  const w = world();
  type Transcript = Parameters<ModelClient['generate']>[0]['transcript'];
  const request = await requestOf(w);
  const toolHistory = Array.from({ length: 100 }, (_, index): Transcript => {
    const id = `call-${index}`;
    return [
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id, name: 'inspect', arguments: JSON.stringify({ index }) }]
      },
      { role: 'tool', content: `receipt ${index}`, toolCallId: id }
    ];
  }).flat();
  const transcript = [request.transcript[0]!, ...toolHistory, ...request.transcript.slice(1)];
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  w.respond(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            body = controller;
          }
        }),
        {
          headers: { 'content-type': 'application/x-ndjson' }
        }
      )
  );
  const delta = vi.fn();
  const running = w.service.client(w.local).generate({
    ...request,
    transcript,
    stream: true,
    onDelta: delta
  });
  await vi.waitFor(() => expect(body).toBeDefined());
  body.enqueue(
    encoder.encode(JSON.stringify({ type: 'delta', delta: { reasoning: '正在分析资料' } }) + '\n')
  );
  await vi.waitFor(() => expect(delta).toHaveBeenCalledWith({ reasoning: '正在分析资料' }));
  body.enqueue(
    encoder.encode(
      JSON.stringify({
        type: 'result',
        data: { response: { content: '分析结果', toolCalls: [] } }
      }) + '\n'
    )
  );
  body.close();
  expect((await running).content).toBe('分析结果');
  const last = vi.mocked(w.fetchImpl).mock.calls.at(-1)!;
  expect(last[1]?.headers).toMatchObject({ accept: 'application/x-ndjson' });
  const wire = deviceModelConversationSchema.parse(w.calls.at(-1)!.body);
  expect(wire.transcript).toEqual(transcript);
});

it.each([false, true])(
  'preserves provider authentication failures without revoking the device (stream=%s)',
  async (stream) => {
    const w = world();
    const request = await requestOf(w);
    w.respond(() =>
      stream
        ? new Response(
            JSON.stringify({ type: 'error', code: 'provider_authentication_failed' }) + '\n',
            {
              headers: { 'content-type': 'application/x-ndjson' }
            }
          )
        : Response.json({ error: { code: 'provider_authentication_failed' } }, { status: 502 })
    );
    await expect(w.service.client(w.local).generate({ ...request, stream })).rejects.toMatchObject({
      code: 'provider_authentication_failed',
      message: 'provider_authentication_failed'
    });
    expect(await w.service.list(w.principal)).toHaveLength(1);
    expect(w.local.generate).not.toHaveBeenCalled();
  }
);

it('keeps an actively progressing stream alive beyond the old absolute three-minute limit', async () => {
  vi.useFakeTimers();
  try {
    const w = world();
    const request = await requestOf(w);
    let body!: ReadableStreamDefaultController<Uint8Array>;
    w.respond(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              body = controller;
            }
          }),
          {
            headers: { 'content-type': 'application/x-ndjson' }
          }
        )
    );
    const delta = vi.fn();
    const running = w.service
      .client(w.local)
      .generate({ ...request, stream: true, onDelta: delta });
    await vi.advanceTimersByTimeAsync(0);
    expect(body).toBeDefined();
    const frame = new TextEncoder().encode(
      JSON.stringify({ type: 'delta', delta: { reasoning: '正在分析' } }) + '\n'
    );
    // An increment every 20s re-arms the 30s per-frame idle window, so the
    // stream outlives the old absolute three-minute limit without tripping it.
    for (let elapsed = 20_000; elapsed <= 200_000; elapsed += 20_000) {
      await vi.advanceTimersByTimeAsync(20_000);
      body.enqueue(frame);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(delta).toHaveBeenCalled();
    body.enqueue(
      new TextEncoder().encode(
        JSON.stringify({
          type: 'result',
          data: { response: { content: '已完成', toolCalls: [] } }
        }) + '\n'
      )
    );
    body.close();
    expect((await running).content).toBe('已完成');
  } finally {
    vi.useRealTimers();
  }
});

it('reserves and settles connected Goal calls against the local lifetime budget', async () => {
  const w = world('organization', 'single-inference-v1');
  const request = await requestOf(w);
  const reservations = new MemoryBudgetReservations();
  const exhausted = vi.fn(async () => {});
  const goalId = newEntityId();
  const client = w.service.client(w.local, {
    quotaGuard: new QuotaGuard({ reservations, forTenant: () => new InMemoryRateWindow() }),
    usageMeter: null,
    traceSink: null,
    goalBudget: async () => ({ tenantId: w.principal.tenantId, goalId, maxTokens: 75, exhausted })
  });
  await client.generate(request);
  await client.generate(request);
  await expect(client.generate(request)).rejects.toMatchObject({
    code: 'goal_token_budget_exhausted'
  });
  const wires = w.calls.filter((call) => call.action === 'conversation');
  expect(wires).toHaveLength(2);
  expect(wires[0]!.body.inferenceBudget).toEqual({
    protocol: 'single-inference-v1',
    maxInputTokens: 40,
    maxOutputTokens: 20,
    inputAccounting: 'capacity-reservation'
  });
  expect(exhausted).toHaveBeenCalledOnce();
  expect(w.local.generate).not.toHaveBeenCalled();
  expect(await reservations.pending()).toEqual([]);
});

it.each([undefined, 'unsupported-v2'])(
  'refuses limited Goals on an unnegotiated connection (%s)',
  async (protocol) => {
    const w = world('organization', protocol);
    const request = await requestOf(w);
    const reservations = new MemoryBudgetReservations();
    const client = w.service.client(w.local, {
      quotaGuard: new QuotaGuard({ reservations, forTenant: () => new InMemoryRateWindow() }),
      usageMeter: null,
      traceSink: null,
      goalBudget: async () => ({
        tenantId: w.principal.tenantId,
        goalId: newEntityId(),
        maxTokens: 100
      })
    });
    await expect(client.generate(request)).rejects.toMatchObject({
      code: 'goal_token_budget_unverifiable'
    });
    expect(w.calls.filter((call) => call.action === 'conversation')).toHaveLength(0);
    expect(await reservations.pending()).toEqual([]);
  }
);

it('retains the connected-call reservation when the response is missing', async () => {
  const w = world('organization', 'single-inference-v1');
  const request = await requestOf(w);
  const reservations = new MemoryBudgetReservations();
  const goalId = newEntityId();
  const client = w.service.client(w.local, {
    quotaGuard: new QuotaGuard({ reservations, forTenant: () => new InMemoryRateWindow() }),
    usageMeter: null,
    traceSink: null,
    goalBudget: async () => ({ tenantId: w.principal.tenantId, goalId, maxTokens: 100 })
  });
  w.respond(() =>
    Response.json({ error: { code: 'provider_service_unavailable' } }, { status: 502 })
  );
  await expect(client.generate(request)).rejects.toThrow();
  await expect(client.generate(request)).rejects.toMatchObject({
    code: 'goal_token_budget_exhausted'
  });
  expect(w.calls.filter((call) => call.action === 'conversation')).toHaveLength(1);
  expect((await reservations.pending()).map((item) => item.amount)).toEqual([60]);
});

it('does not treat a local context count as a remote provider token bound', async () => {
  const w = world('organization', 'single-inference-v1');
  const request = await requestOf(w);
  const reservations = new MemoryBudgetReservations();
  const goalId = newEntityId();
  const client = w.service.client(w.local, {
    quotaGuard: new QuotaGuard({ reservations, forTenant: () => new InMemoryRateWindow() }),
    usageMeter: null,
    traceSink: null,
    goalBudget: async () => ({ tenantId: w.principal.tenantId, goalId, maxTokens: 59 })
  });
  const contextBudget = { count: { precision: 'exact', upperBound: 1 } } as unknown as NonNullable<
    import('@keeco/agent-runtime').ModelGenerateRequest['contextBudget']
  >;
  await expect(client.generate({ ...request, contextBudget })).rejects.toMatchObject({
    code: 'goal_token_budget_exhausted'
  });
  expect(w.calls.filter((call) => call.action === 'conversation')).toHaveLength(0);
  expect(await reservations.pending()).toEqual([]);
});

it('charges Skill test inference to its retained Goal origin without bypassing the shared limit', async () => {
  const w = world('organization', 'single-inference-v1');
  const request = await requestOf(w);
  const reservations = new MemoryBudgetReservations();
  const goalId = newEntityId();
  const adapter = connectedAuthoringModels(w.service, {
    quotaGuard: new QuotaGuard({ reservations, forTenant: () => new InMemoryRateWindow() }),
    usageMeter: null,
    traceSink: null,
    goalBudget: async () => ({ tenantId: w.principal.tenantId, goalId, maxTokens: 75 })
  });
  const local = vi.fn(async () => ({ modelFingerprint: 'local' }));
  const call = adapter.wrap(local);
  const input = {
    ...w.principal,
    modelOrigin: request.invocation,
    modelIdentifier: request.invocation.modelIdentifier,
    expectedModelFingerprint: request.invocation.modelSemanticDigest,
    generate: { transcript: request.transcript, tools: [], stream: false }
  };
  expect((await call(input)).content).toBe('blue');
  await call(input);
  await expect(call(input)).rejects.toMatchObject({ code: 'goal_token_budget_exhausted' });
  expect(w.calls.filter((row) => row.action === 'conversation')).toHaveLength(2);
  expect(local).not.toHaveBeenCalled();
  expect(await reservations.pending()).toEqual([]);
});

it('refuses missing or foreign Skill origins, changed fingerprints and mutated inference limits before dispatch', async () => {
  const w = world('organization', 'single-inference-v1');
  const request = await requestOf(w);
  const call = connectedAuthoringModels(w.service, undefined).wrap(async () => ({
    modelFingerprint: 'local'
  }));
  const input = {
    ...w.principal,
    modelIdentifier: request.invocation.modelIdentifier,
    expectedModelFingerprint: request.invocation.modelSemanticDigest,
    generate: { transcript: request.transcript, tools: [], stream: false }
  };
  await expect(call(input)).rejects.toThrow('creator_model_origin_required');
  await expect(
    call({
      ...input,
      modelOrigin: {
        ...request.invocation,
        principal: {
          ...request.invocation.principal,
          subjectId: 'someone-else'
        }
      }
    })
  ).rejects.toThrow('creator_model_origin_required');
  await expect(
    call({ ...input, modelOrigin: request.invocation, expectedModelFingerprint: 'changed' })
  ).rejects.toThrow('creator_model_changed');
  await expect(
    call({
      ...input,
      modelOrigin: request.invocation,
      generate: {
        ...input.generate,
        callBudget: {
          maxInputTokens: 40,
          maxOutputTokens: 20,
          inputAccounting: 'capacity-reservation'
        },
        beforeDispatch: async (current) => {
          delete current.callBudget;
        }
      }
    })
  ).rejects.toThrow('creator_model_budget_changed');
  expect(w.calls.filter((row) => row.action === 'conversation')).toHaveLength(0);
  const actor = { ...w.principal, sessionId: 'session' };
  const adapter = connectedAuthoringModels(w.service, undefined);
  w.calls.splice(0);
  const listed = await adapter.models.list(actor);
  expect(w.calls.filter((row) => row.action === 'catalog')).toHaveLength(1);
  expect(listed[0]!.revisionDigest).toBe(
    (await adapter.models.capture(actor, listed[0]!.id)).revisionDigest
  );
});

it.each(['original input', 'adopted steer'])(
  'composed connected client refuses revoked %s before any conversation send',
  async () => {
    const w = world();
    const request = await requestOf(w);
    const original = vi.fn(async () => {});
    const validateInput = vi.fn(async () => {
      throw new Error('files_read_denied');
    });
    const client = createPersonalLocalModelClient({
      store: new InMemoryModelCatalogStore(),
      principal: w.principal,
      credentials: new ProviderCredentialResolver({
        encrypt: () => {
          throw new Error('unused local credentials');
        },
        decrypt: () => {
          throw new Error('unused local credentials');
        }
      }),
      requireInvocation: true,
      validateInput,
      composeClient: (local, governance) => w.service.client(local, governance)
    });
    await expect(client.generate({ ...request, beforeDispatch: original })).rejects.toThrow(
      'files_read_denied'
    );
    expect(validateInput).toHaveBeenCalledOnce();
    expect(original).toHaveBeenCalledOnce();
    expect(w.calls.filter((call) => call.action === 'conversation')).toHaveLength(0);
  }
);

// Real SQLite Run/native model-input/Session evidence + the production connected composition.
// The final authority refuses before any conversation request; no model response is simulated.
it.each([
  ['original', 'revoke'],
  ['adopted', 'revoke'],
  ['original', 'stop'],
  ['adopted', 'stop'],
  ['original', 'late'],
  ['adopted', 'late'],
  ['original', 'credential'],
  ['adopted', 'credential'],
  ['adopted', 'retry']
] as const)(
  'blocks composed connected sends for %s attachment text after %s',
  async (mode, operation) => {
    let w: ReturnType<typeof world> | undefined;
    const f = await filesNativeModelFixture(mode, async (owner) => {
      w = world('organization', undefined, undefined, owner);
      const identifier = (await w.service.list(w.principal))[0]!.identifier;
      const model = await w.service
        .authority(w.localAuthority, new InMemoryModelCatalogStore())
        .resolveAuthorized(w.principal, identifier);
      return {
        ...model,
        identifier,
        semanticDigest: modelSemanticDigest({ ...model, identifier })
      };
    });
    try {
      const connected = w!;
      await f.validate(f.owner, f.invocation);
      if (operation === 'revoke') await f.revokeFiles();
      else if (operation === 'stop') await f.deny();
      const original = vi.fn(async () => {});
      if (operation === 'retry')
        connected.respond(async () => {
          await f.deny();
          return Response.json({ error: { code: 'provider_timeout' } }, { status: 504 });
        });
      const client = createPersonalLocalModelClient({
        store: new InMemoryModelCatalogStore(),
        principal: f.owner,
        credentials: new ProviderCredentialResolver({
          encrypt: () => {
            throw new Error('unused');
          },
          decrypt: () => {
            throw new Error('unused');
          }
        }),
        requireInvocation: true,
        validateInput: f.validate,
        composeClient: (local, governance) => connected.service.client(local, governance)
      });
      await expect(
        client.generate({
          transcript: [{ role: 'user', content: 'previously extracted private content' }],
          tools: [],
          invocation: f.invocation,
          beforeDispatch: original,
          ...(operation === 'late' || operation === 'credential'
            ? {
                beforeInferenceDispatch: async () => {
                  if (operation === 'late') await f.deny();
                  else connected.onCredential(f.deny);
                }
              }
            : {})
        })
      ).rejects.toThrow();
      if (operation === 'retry') {
        await expect(
          client.generate({
            transcript: [{ role: 'user', content: 'previously extracted private content' }],
            tools: [],
            invocation: f.invocation,
            beforeDispatch: original
          })
        ).rejects.toThrow('local_owner_inactive');
      }
      expect(original).toHaveBeenCalled();
      expect(connected.calls.filter((call) => call.action === 'conversation')).toHaveLength(
        operation === 'retry' ? 1 : 0
      );
      expect(f.seen).toContain(mode === 'adopted' ? f.adopted.inputId : f.initial.inputId);
      expect(f.seen).not.toContain(f.hidden.inputId);
    } finally {
      await f.cleanup();
    }
  }
);

it('charges application auxiliary inference to the parent goal with independent audit requests', async () => {
  const w = world('organization', 'single-inference-v1');
  const request = await requestOf(w);
  const reservations = new MemoryBudgetReservations();
  const goalId = newEntityId();
  const governance = {
    quotaGuard: new QuotaGuard({ reservations, forTenant: () => new InMemoryRateWindow() }),
    usageMeter: null,
    traceSink: null,
    goalBudget: async () => ({ tenantId: w.principal.tenantId, goalId, maxTokens: 75 })
  };
  const call = () =>
    w.service.generateAuxiliary(
      w.principal,
      request.invocation.modelIdentifier,
      request.invocation.modelSemanticDigest,
      { transcript: request.transcript, tools: [], auditRequestId: newEntityId() },
      request.invocation,
      governance
    );
  expect((await call()).content).toBe('blue');
  await call();
  await expect(call()).rejects.toMatchObject({ code: 'goal_token_budget_exhausted' });
  expect(w.calls.filter((row) => row.action === 'conversation')).toHaveLength(2);
  expect(await reservations.pending()).toEqual([]);
});

it('refuses an application auxiliary call after model identity changes or authority is revoked', async () => {
  const w = world();
  const request = await requestOf(w);
  const governance = {
    quotaGuard: new QuotaGuard({ forTenant: () => new InMemoryRateWindow() }),
    usageMeter: null,
    traceSink: null
  };
  await expect(
    w.service.generateAuxiliary(
      w.principal,
      request.invocation.modelIdentifier,
      'stale-fingerprint',
      { transcript: [], tools: [], auditRequestId: newEntityId() },
      request.invocation,
      governance
    )
  ).rejects.toThrow();
  const guard = vi.fn(async () => {
    throw Error('application revoked');
  });
  await expect(
    w.service.generateAuxiliary(
      w.principal,
      request.invocation.modelIdentifier,
      request.invocation.modelSemanticDigest,
      { transcript: [], tools: [], auditRequestId: newEntityId(), beforeDispatch: guard },
      request.invocation,
      governance
    )
  ).rejects.toThrow('application revoked');
  expect(w.calls.filter((row) => row.action === 'conversation')).toHaveLength(0);
});
