import { shippedSkillDigest } from '@keeco/plugins/composition/skill-offers';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { createReferenceAssembly } from '@keeco/agent-protocol';
import { memoryCallPlugin } from '../packages/execution-plane/src/memory-call-records.js';
import {
  InMemorySessionStore,
  createMemorySessionCore,
  type SessionInputRecord
} from '@keeco/session';
import {
  observeHarnessTimings,
  sealModelDispatchInput,
  type CallCorrelationRecord
} from '@keeco/harness';
import type { RunRecord } from '@keeco/agent-runtime';
import { memoryMaterialDigest, type ResourceMemoryMaterials } from '@keeco/plugins/memory';
import { hasEnteredMemory } from '../packages/execution-plane/src/session-memory-event.js';
import { createLedgerRunFactsPort } from '../packages/execution-plane/src/session-run-facts.js';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteReplyFeedbackStore } from '../apps/api/src/feedback-store.js';
import {
  memoryQueryFor,
  replyFeedbackSignal,
  type MemoryFeedback
} from '../packages/execution-plane/src/memory-query.js';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
function observeRequestDigests() {
  const digests = vi.fn();
  const detach = observeHarnessTimings(({ name }) => {
    if (name === 'modelInput.digest') digests();
  });
  cleanup.push(async () => detach());
  return digests;
}
function memoryInput(content: string) {
  const references = [{ id: 'keeco.core-memory', content, digest: memoryMaterialDigest(content) }];
  return sealModelDispatchInput({
    contextEvidence: [{ kind: 'keeco.references', value: { references } }]
  });
}
async function fixture(projected = true, part = 'body') {
  const actor = { tenantId: newEntityId(), userId: newEntityId() },
    sessionId = newEntityId(),
    runId = newEntityId(),
    callId = newEntityId();
  const core = createMemorySessionCore(),
    sessions = new InMemorySessionStore(core);
  await sessions.createSession({
    sessionId,
    ...actor,
    workspaceId: newEntityId(),
    ownerType: 'human',
    ownerId: actor.userId,
    title: '记忆验收',
    now: new Date()
  });
  const itemId = `native-call:${runId}:${callId}`;
  const payload = { kind: 'model', runId, callId, sourceInputSeq: 1 };
  if (projected)
    await sessions.foldItemEvent(actor, sessionId, {
      itemId,
      kind: 'call',
      parentItemId: null,
      audience: 'members',
      throughSeq: 1,
      payload,
      now: new Date()
    });
  else
    await sessions.appendEvents(actor, sessionId, [
      {
        eventId: `call-event:${callId}`,
        itemId,
        type: 'call.updated',
        source: { kind: 'run', id: runId, eventId: `call-event:${callId}` },
        actor: { type: 'service', id: 'run-projection' },
        payload,
        occurredAt: new Date()
      }
    ]);
  const run = {
    id: runId,
    tenantId: actor.tenantId,
    executionKind: 'harness',
    input: {
      principal: { subject: { kind: 'user', id: actor.userId } },
      sessionContext: { sessionId, sourceInputSeq: 1 }
    }
  } as unknown as RunRecord;
  const text = '历史原文';
  const material = {
    source: {
      provider: 'keeco.memory',
      resourceType: 'personal',
      id: newEntityId(),
      part,
      revision: '3',
      digest: memoryMaterialDigest(text)
    },
    label: '个人记忆',
    visibility: 'private' as const,
    form: 'original' as const,
    mediaType: 'text/plain' as const,
    text
  };
  const snapshot: ResourceMemoryMaterials = {
    format: 'keeco.resource-memory.v1',
    scope: { kind: 'resource', ...actor, sessionId },
    trust: 'reference',
    materials: [material],
    selection: {
      policy: { id: 'context.relevance', version: '1' },
      inputDigest: 'input',
      sourceDigest: 'sources',
      queryDigest: 'query',
      maxBytes: null,
      materials: [
        {
          key: JSON.stringify(Object.values(material.source).slice(0, 4)),
          revision: '3',
          digest: material.source.digest,
          disposition: 'selected'
        }
      ]
    }
  };
  const content = JSON.stringify(snapshot);
  let call: CallCorrelationRecord = {
    runId,
    callId,
    attemptId: newEntityId(),
    providerOrTool: 'model',
    kind: 'model',
    dispatchState: 'completed',
    modelInput: {
      ...memoryInput(content),
      entry: { version: 'native-model-entry-v1', phase: 'entered', attempts: 1, priorAttempts: [] }
    }
  };
  const authorizeHistory = vi.fn(async () => true);
  const ledger = { loadCorrelations: vi.fn(async () => [structuredClone(call)]) };
  const ctx = new Context(),
    fiber = ctx.plugin(
      memoryCallPlugin({
        sessions,
        runs: { getRun: async () => structuredClone(run) },
        ledger,
        memory: () => ({
          readMaterials: async () => {
            throw new Error('must not reconstruct');
          },
          authorizeHistory
        })
      })
    );
  await fiber;
  cleanup.push(() => fiber.dispose());
  const read = () => ctx.get('memoryCalls')!.read(actor, sessionId, itemId);
  return {
    actor,
    content,
    material,
    core,
    sessions,
    sessionId,
    run,
    ledger,
    authorizeHistory,
    read,
    call: () => call,
    setCall: (value: CallCorrelationRecord) => {
      call = value;
    },
    itemId,
    ctx,
    fiber
  };
}
async function conversation(feedbackFor?: MemoryFeedback) {
  const f = await fixture(true, 'entry');
  const { actor, sessionId, run: previous } = f;
  const session = (await f.sessions.getSession(actor, sessionId))!;
  const scope = { tenantId: actor.tenantId, workspaceId: session.workspaceId };
  const principal = {
    ...scope,
    source: 'http-session' as const,
    subject: { kind: 'user' as const, id: actor.userId },
    delegatedBy: null,
    accountAuthentication: {
      kind: 'account-session' as const,
      accountId: newEntityId(),
      sessionId: newEntityId()
    }
  };
  const binding = {
    principal,
    agent: null,
    closureDigest: 'accepted',
    tools: [{ capability: 'office.use' }]
  };
  const submission = (id: string, inputSeq: number): SessionInputRecord => {
    const inputId = newEntityId();
    return {
      id: inputId,
      tenantId: actor.tenantId,
      sessionId,
      inputSeq,
      kind: 'advance',
      actorType: 'human',
      actorId: actor.userId,
      targetRunId: null,
      expectedControlRevision: null,
      content: { text: '用户输入' },
      queuePosition: null,
      blockedReason: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      attachmentVersionIds: [],
      authorityCeiling: { ...scope, executionBinding: binding },
      status: inputSeq === 1 ? 'processed' : 'applied',
      claim: { claimedByRun: id, requestRef: `session-input:${inputId}` }
    };
  };
  const runId = newEntityId();
  const origin = submission(previous.id, 1),
    reply = submission(runId, 2);
  const context = {
    sessionId,
    policyRevision: session.policyRevision,
    sourceInputSeq: 1,
    digest: 'snapshot'
  };
  Object.assign(previous, {
    ...scope,
    status: 'succeeded',
    binding,
    idempotencyKey: `session-input:${origin.id}`,
    input: { principal, sessionContext: { ...context, answeringInputSeq: 1, sections: [] } }
  });
  const prompt = '我会先核对时间。';
  const message = {
    role: 'agent' as const,
    text: '你会先核对什么？',
    inputId: null,
    sourceItemId: `message:${previous.id}:${f.call().callId}`
  };
  const current: RunRecord = {
    ...previous,
    id: runId,
    status: 'running',
    idempotencyKey: `session-input:${reply.id}`,
    input: {
      ...previous.input,
      prompt,
      sessionContext: {
        ...context,
        answeringInputSeq: 2,
        sections: [{ role: 'input', inputId: origin.id, text: '上一轮内容不应进入检索词' }, message]
      }
    }
  };
  const query = memoryQueryFor({
    runs: {
      getRun: async (id) => (id === runId ? current : id === previous.id ? previous : null),
      revalidateSessionRun: async () => ({ ok: true })
    },
    sessions: f.sessions,
    admission: { listInputs: async () => [origin, reply] },
    feedbackFor,
    calls: () => f.ctx.get('memoryCalls')
  });
  const read = () => query({ principal, scope, runId, sessionId });
  const call = { ...f.call(), receipt: { outcome: 'succeeded' as const } };
  f.setCall(call);
  return {
    f,
    actor,
    sessionId,
    previous,
    origin,
    reply,
    message,
    current,
    query,
    read,
    call,
    prompt,
    scope,
    principal
  };
}

it('passes only the skill entries sealed to the current owner submission', async () => {
  const { current, reply, read, prompt } = await conversation();
  const digest = memoryMaterialDigest('user-selected skill');
  const skill = {
    skillId: newEntityId(),
    revisionId: newEntityId(),
    revisionSourceDigest: digest,
    entryContentDigest: digest,
    manifestDigest: null
  };
  current.binding = { ...current.binding!, skills: [skill] };
  expect(await read()).not.toHaveProperty('skillEntries');
  reply.authorityCeiling = {
    ...(reply.authorityCeiling as object),
    executionBinding: current.binding
  };
  await expect(read()).resolves.toMatchObject({ skillEntries: [digest] });
  current.parentRunId = newEntityId();
  await expect(read()).resolves.toEqual(prompt);
});

it('carries only selected source pins from the immediately preceding private human turn', async () => {
  const { f, actor, sessionId, previous, origin, message, current, read, call, prompt } =
    await conversation();
  const { id, revision, digest } = f.material.source;
  await expect(read()).resolves.toEqual({
    prompt,
    previous: [{ id, revision, digest }],
    lastReply: message.text
  });
  f.authorizeHistory.mockResolvedValueOnce(false);
  await expect(read()).resolves.toBe(prompt);
  f.setCall({
    ...call,
    modelInput: { ...call.modelInput!, entry: { ...call.modelInput!.entry!, phase: 'prepared' } }
  });
  await expect(read()).resolves.toBe(prompt);
  f.setCall(call);
  f.ledger.loadCorrelations.mockClear();
  previous.binding = {
    ...previous.binding!,
    agent: { agentId: newEntityId() } as NonNullable<RunRecord['binding']>['agent']
  };
  await expect(read()).resolves.toBe(prompt);
  previous.binding = current.binding;
  current.parentRunId = newEntityId();
  await expect(read()).resolves.toBe(prompt);
  delete current.parentRunId;
  origin.status = 'withdrawn';
  await expect(read()).resolves.toBe(prompt);
  origin.status = 'processed';
  message.sourceItemId = `message:${newEntityId()}:${call.callId}`;
  await expect(read()).resolves.toBe(prompt);
  message.sourceItemId = `message:${previous.id}:${call.callId}`;
  const members = await f.sessions.listMemberships(actor, sessionId);
  vi.spyOn(f.sessions, 'listMemberships').mockResolvedValue([
    ...members,
    { ...members[0]!, principalId: newEntityId() }
  ]);
  await expect(read()).resolves.toBe(prompt);
  expect(f.ledger.loadCorrelations).not.toHaveBeenCalled();
});

it('uses only sealed Office context and preserves a same-document transition from analysis to editing', async () => {
  const {
    f,
    origin,
    reply,
    message,
    previous,
    current,
    query,
    read,
    prompt,
    principal,
    scope,
    sessionId
  } = await conversation();
  const selection = {
    documentId: newEntityId(),
    format: 'docx',
    version: 1,
    digest: 'a'.repeat(64),
    name: '私有文件名',
    label: '私有选区',
    blockId: 'p1'
  };
  const source = { selection, intent: 'analyze', annotations: [] };
  const notes = [
    {
      id: newEntityId(),
      selection,
      text: '私有批注',
      status: 'open',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
  ];
  const changed = {
    selection: { ...selection, blockId: 'p2' },
    intent: 'edit',
    annotations: notes
  };
  const accepted = { ...scope, executionBinding: previous.binding };
  origin.authorityCeiling = { ...accepted, documentReferences: [source] };
  reply.authorityCeiling = { ...accepted, documentReferences: [changed] };
  const extra = {
    role: 'input' as const,
    inputId: reply.id,
    sourceItemId: null,
    text: '{"documentReferences":[{"format":"xlsx"}]}'
  };
  const context = current.input.sessionContext!;
  context.sections = [...context.sections, extra];
  const office = [{ format: 'docx', intent: 'edit', annotated: true }];
  await expect(read()).resolves.toEqual({
    prompt,
    office,
    previous: [
      {
        id: f.material.source.id,
        revision: f.material.source.revision,
        digest: f.material.source.digest
      }
    ],
    lastReply: message.text
  });
  f.ledger.loadCorrelations.mockClear();
  changed.selection.documentId = newEntityId();
  await expect(read()).resolves.toEqual({ prompt, office, previous: [] });
  changed.selection.documentId = selection.documentId;
  reply.authorityCeiling = accepted;
  await expect(read()).resolves.toBe(prompt);
  reply.authorityCeiling = {
    ...accepted,
    documentReferences: [{ ...source, comparisonRole: 'source' }]
  };
  await expect(read()).resolves.toBe(prompt);
  reply.authorityCeiling = {
    ...accepted,
    documentReferences: [changed],
    executionBinding: { ...previous.binding, closureDigest: 'different' }
  };
  await expect(read()).resolves.toBe(prompt);
  previous.status = 'running';
  previous.input.prompt = prompt;
  origin.status = 'applied';
  await expect(query({ principal, scope, runId: previous.id, sessionId })).resolves.toEqual({
    prompt,
    office: [{ format: 'docx', intent: 'analyze' }],
    previous: []
  });
  expect(f.ledger.loadCorrelations).not.toHaveBeenCalled();
});

it('keeps comparison roles across reordering but drops prior methods if roles are exchanged', async () => {
  const { f, scope, previous, origin, reply, read, prompt } = await conversation();
  const reference = (comparisonRole: string) => ({
    selection: {
      documentId: newEntityId(),
      format: 'docx',
      version: 1,
      digest: 'a'.repeat(64),
      blockId: 'p1',
      name: '材料',
      label: '选区'
    },
    comparisonRole,
    intent: 'analyze',
    annotations: []
  });
  const a = reference('source'),
    b = reference('target');
  const accepted = { ...scope, executionBinding: previous.binding };
  origin.authorityCeiling = { ...accepted, documentReferences: [a, b] };
  reply.authorityCeiling = { ...accepted, documentReferences: [b, a] };
  const office = [
    { format: 'docx', intent: 'analyze', comparisonRole: 'target' },
    { format: 'docx', intent: 'analyze', comparisonRole: 'source' }
  ];
  await expect(read()).resolves.toMatchObject({ office, previous: [{ id: f.material.source.id }] });
  f.ledger.loadCorrelations.mockClear();
  reply.authorityCeiling = {
    ...accepted,
    documentReferences: [
      { ...a, comparisonRole: 'target' },
      { ...b, comparisonRole: 'source' }
    ]
  };
  await expect(read()).resolves.toEqual({ prompt, office, previous: [] });
  expect(f.ledger.loadCorrelations).not.toHaveBeenCalled();
});

it('projects only method revisions adopted by the authorized previous call, outside the inspection API', async () => {
  const { f, scope, sessionId, previous, current, reply, principal, call, read, prompt } =
    await conversation();
  const request = { runId: previous.id, scope, sessionId, principal };
  const pin = { id: 'office.word-review', version: '1' };
  const method = {
    id: 'keeco.work-methods',
    version: '1',
    content: JSON.stringify({
      trust: 'reference',
      methods: [{ ...pin, name: '方法名称', reason: 'office', steps: '不得复制正文' }]
    })
  };
  const memory = { id: 'keeco.core-memory', version: '5', content: '' };
  const assembly = createReferenceAssembly(request, [memory, method]);
  const apply = (value: typeof assembly) =>
    f.setCall({
      ...call,
      modelInput: {
        ...sealModelDispatchInput({ contextEvidence: [{ kind: 'keeco.references', value }] }),
        entry: call.modelInput!.entry!
      }
    });
  apply(assembly);
  await expect(read()).resolves.toBe(prompt);
  const digest = shippedSkillDigest('work-methods', 'work-method-matching')!;
  current.binding = {
    ...current.binding!,
    skills: [
      {
        skillId: newEntityId(),
        revisionId: newEntityId(),
        revisionSourceDigest: digest,
        entryContentDigest: digest,
        manifestDigest: null
      }
    ]
  };
  reply.authorityCeiling = {
    ...(reply.authorityCeiling as object),
    executionBinding: current.binding
  };
  const fresh = { prompt, previous: [], skillEntries: [digest] };
  await expect(read()).resolves.toEqual({
    ...fresh,
    priorSkillReferences: [{ source: method.id, pins: [pin] }]
  });
  expect(JSON.stringify(await f.read())).not.toContain(pin.id);
  apply({ ...assembly, request: { ...request, sessionId: newEntityId() } });
  await expect(read()).resolves.toEqual(fresh);
  apply({ ...assembly, references: [...assembly.references, assembly.references[1]!] });
  await expect(read()).resolves.toEqual(fresh);
  apply({
    ...assembly,
    references: [assembly.references[0]!, { ...assembly.references[1]!, digest: 'invalid' }]
  });
  await expect(read()).resolves.toEqual(fresh);
  apply(createReferenceAssembly(request, [{ ...memory, content: f.content }, method]));
  await expect(read()).resolves.toMatchObject({
    previous: [{ id: f.material.source.id }],
    priorSkillReferences: [{ source: method.id, pins: [pin] }]
  });
  f.authorizeHistory.mockResolvedValueOnce(false);
  await expect(read()).resolves.toEqual(fresh);
});

it('reads the owner’s current rating only on the confirmed adjacent reply, never the feedback text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-reply-signal-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const store = await openSqliteReplyFeedbackStore(db);
  const feedback = vi.fn(replyFeedbackSignal(store));
  const { f, actor, sessionId, message, read, call, prompt, previous, reply, scope, principal } =
    await conversation(feedback);
  const reference = { ...actor, sessionId, itemId: message.sourceItemId };
  const rating = { rating: 'down' as const, reasons: [], details: '私密评价内容' };
  await store.save({ ...reference, userId: newEntityId() }, rating);
  await store.save({ ...reference, itemId: newEntityId() }, rating);
  await expect(read()).resolves.not.toHaveProperty('feedback');
  expect(feedback).not.toHaveBeenCalled();
  await f.sessions.foldItemEvent(actor, sessionId, {
    itemId: message.sourceItemId,
    kind: 'agent_message',
    parentItemId: null,
    audience: 'members',
    throughSeq: 2,
    payload: { runId: previous.id, callId: call.callId, sourceInputSeq: 1 },
    now: new Date()
  });
  await expect(read()).resolves.not.toHaveProperty('feedback');
  expect(feedback).toHaveBeenCalledWith(reference);
  await store.save(reference, rating);
  const result = await read();
  expect(result).toMatchObject({ feedback: 'negative' });
  expect(JSON.stringify(result)).not.toContain(rating.details);
  await store.save(reference, { ...rating, rating: 'up' });
  await expect(read()).resolves.toMatchObject({ feedback: 'positive' });
  f.setCall({
    ...call,
    modelInput: {
      ...sealModelDispatchInput({
        contextEvidence: [
          {
            kind: 'keeco.references',
            value: { references: [{ id: 'keeco.core-memory', content: null }] }
          }
        ]
      }),
      entry: call.modelInput!.entry!
    }
  });
  await expect(read()).resolves.toEqual({ prompt, previous: [], feedback: 'positive' });
  const pin = { id: 'finance.variance', version: '1' };
  const value = createReferenceAssembly({ runId: previous.id, scope, sessionId, principal }, [
    { id: 'keeco.core-memory', version: '5', content: '' },
    {
      id: 'keeco.work-methods',
      version: '1',
      content: JSON.stringify({ trust: 'reference', methods: [pin] })
    }
  ]);
  f.setCall({
    ...call,
    modelInput: {
      ...sealModelDispatchInput({ contextEvidence: [{ kind: 'keeco.references', value }] }),
      entry: call.modelInput!.entry!
    }
  });
  await store.save(reference, rating);
  await expect(read()).resolves.toEqual({
    prompt,
    previous: [],
    feedback: 'negative'
  });
  f.setCall(call);
  feedback.mockClear();
  f.authorizeHistory.mockResolvedValueOnce(false);
  await expect(read()).resolves.toBe(prompt);
  reply.attachmentVersionIds = [newEntityId()];
  await expect(read()).resolves.toBe(prompt);
  expect(feedback).not.toHaveBeenCalled();
});
it('reads original versions from the sealed request without reconstructing current memory', async () => {
  const f = await fixture();
  const digests = observeRequestDigests();
  expect(await f.read()).toMatchObject({
    state: 'entered',
    policy: { version: '1' },
    materials: [{ text: '历史原文', source: { revision: '3' }, reason: 'selected' }]
  });
  expect(digests).toHaveBeenCalledOnce();
  expect(f.authorizeHistory).toHaveBeenCalledTimes(2);
});

it('skips full hashing for empty memory and revalidates every material-bearing request', async () => {
  const f = await fixture();
  const scope = { ...f.actor, sessionId: f.sessionId };
  const call = structuredClone(f.call());
  const content = JSON.stringify({ ...JSON.parse(f.content), materials: [] });
  const empty = {
    ...call,
    modelInput: { ...memoryInput(content), entry: call.modelInput!.entry! }
  };
  const malformed = structuredClone(call);
  const get = vi.fn();
  Object.defineProperty(malformed.modelInput!.request, 'contextEvidence', { get });
  const digests = observeRequestDigests();
  expect(hasEnteredMemory(structuredClone(empty), scope)).toBe(false);
  expect(hasEnteredMemory(malformed, scope)).toBe(false);
  expect(get).not.toHaveBeenCalled();
  expect(digests).not.toHaveBeenCalled();
  expect(hasEnteredMemory(call, scope)).toBe(true);
  expect(digests).toHaveBeenCalledOnce();
  Object.assign(call.modelInput!.request, { system: 'tampered' });
  expect(hasEnteredMemory(call, scope)).toBe(false);
});

it('checks one model input at a time and remembers only settled memory evidence in scope', async () => {
  const f = await fixture();
  const call = f.call();
  const { modelInput, ...progress } = call;
  const port = createLedgerRunFactsPort({
    runs: { getRun: async () => f.run, listCalls: async () => [] },
    ledger: {
      ...f.ledger,
      loadProgressCorrelations: async () => [progress],
      loadRunInputs: async () => []
    }
  });
  const check = async (sessionId = f.sessionId) =>
    (await port.getRun(f.actor.tenantId, f.run.id))?.enteredMemory?.(sessionId, call.callId);
  f.setCall({
    ...call,
    dispatchState: 'in-flight',
    modelInput: { ...modelInput!, entry: { ...modelInput!.entry!, phase: 'prepared' } }
  });
  expect(await check()).toBe(false);
  f.setCall({ ...call, receipt: { outcome: 'succeeded' } });
  expect(await check()).toBe(true);
  expect(await check()).toBe(true);
  expect(f.ledger.loadCorrelations).toHaveBeenCalledTimes(2);
  expect(f.ledger.loadCorrelations).toHaveBeenCalledWith(f.run.id, [call.callId]);
  expect(await check(newEntityId())).toBe(false);
});

it('projects memory presence only for a sealed entered request of this session and owner', async () => {
  const f = await fixture();
  const scope = { ...f.actor, sessionId: f.sessionId };
  expect(hasEnteredMemory(f.call(), scope)).toBe(true);
  expect(hasEnteredMemory(f.call(), { ...scope, userId: newEntityId() })).toBe(false);
  expect(hasEnteredMemory(f.call(), { ...scope, sessionId: newEntityId() })).toBe(false);
  const call = f.call();
  expect(
    hasEnteredMemory(
      {
        ...call,
        modelInput: {
          ...call.modelInput!,
          entry: { ...call.modelInput!.entry!, phase: 'prepared' }
        }
      },
      scope
    )
  ).toBe(false);
  expect(
    hasEnteredMemory(
      { ...call, modelInput: { ...call.modelInput!, requestDigest: 'sha256:' + '0'.repeat(64) } },
      scope
    )
  ).toBe(false);
  expect(
    hasEnteredMemory(
      {
        ...call,
        modelInput: {
          ...sealModelDispatchInput({ contextEvidence: [] }),
          entry: call.modelInput!.entry!
        }
      },
      scope
    )
  ).toBe(false);
});
it('hides all source metadata when authorization is revoked', async () => {
  const f = await fixture();
  f.authorizeHistory.mockResolvedValue(false);
  const result = await f.read();
  expect(result.materials).toEqual([]);
  expect(result.restricted).toBe(true);
  expect(JSON.stringify(result)).not.toContain('个人记忆');
});
it('rejects membership revocation and history-window restrictions before reading calls', async () => {
  const f = await fixture();
  const member = [...f.core.memberships.values()][0]!;
  member.historyGrant = false;
  member.historyFromInputSeq = 2;
  await expect(f.read()).rejects.toThrow('memory_call_denied');
  expect(f.ledger.loadCorrelations).not.toHaveBeenCalled();
  member.historyGrant = true;
  member.status = 'removed';
  await expect(f.read()).rejects.toThrow('memory_call_denied');
});
it('rechecks source rights and session membership during the read', async () => {
  const f = await fixture();
  f.authorizeHistory.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(f.read()).rejects.toThrow('memory_call_changed');
  f.authorizeHistory.mockImplementationOnce(async () => {
    [...f.core.memberships.values()][0]!.status = 'removed';
    return true;
  });
  await expect(f.read()).rejects.toThrow('memory_call_denied');
});
it('rejects modified digests and replaced inputs; distinguishes prepared and missing history', async () => {
  const f = await fixture();
  const call = f.call();
  f.setCall({
    ...call,
    modelInput: { ...call.modelInput!, entry: { ...call.modelInput!.entry!, phase: 'prepared' } }
  });
  expect((await f.read()).state).toBe('prepared');
  const { modelInput: _input, ...withoutInput } = call;
  f.setCall(withoutInput);
  expect((await f.read()).state).toBe('unrecorded');
  f.setCall({ ...call, modelInput: { ...call.modelInput!, requestDigest: 'corrupt' } });
  await expect(f.read()).rejects.toThrow('memory_call_invalid');
  const malformed = structuredClone(call);
  const get = vi.fn();
  Object.defineProperty(malformed.modelInput!, 'entry', { get });
  f.ledger.loadCorrelations.mockResolvedValueOnce([malformed]);
  await expect(f.read()).rejects.toThrow('memory_call_invalid');
  expect(get).not.toHaveBeenCalled();
  f.setCall(call);
  f.ledger.loadCorrelations
    .mockResolvedValueOnce([call])
    .mockResolvedValueOnce([{ ...call, attemptId: newEntityId() }]);
  await expect(f.read()).rejects.toThrow('memory_call_changed');
});
it('rejects foreign or duplicate replacement projection results and plugin unload', async () => {
  const f = await fixture();
  const rows = await f.sessions.readItemEvidence(f.actor, f.sessionId, [f.itemId]);
  vi.spyOn(f.sessions, 'readItemEvidence')
    .mockResolvedValueOnce([rows[0]!, rows[0]!])
    .mockResolvedValueOnce([{ ...rows[0]!, sessionId: newEntityId() }]);
  await expect(f.read()).rejects.toThrow('memory_call_denied');
  await expect(f.read()).rejects.toThrow('memory_call_denied');
  const service = f.ctx.get('memoryCalls')!;
  await f.fiber.dispose();
  await expect(service.read(f.actor, f.sessionId, f.itemId)).rejects.toThrow();
});

it('keeps a source outage distinct from a denied or empty memory result', async () => {
  const f = await fixture();
  f.authorizeHistory.mockRejectedValueOnce(new Error('database disconnected'));
  await expect(f.read()).rejects.toThrow('memory_call_unavailable');
});

it('reads a committed memory call before a separate items request advances the projection', async () => {
  const f = await fixture(false);
  expect(await f.read()).toMatchObject({
    state: 'entered',
    restricted: false,
    materials: [expect.objectContaining({ text: '历史原文' })]
  });
});
