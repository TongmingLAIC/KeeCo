// Protocol/storage tests only; real-provider writing acceptance is separate.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { GoalModelBudgetError } from '@keeco/execution-plane';
import { createLocalOfficePublicationReview } from '../apps/api/src/local-office-publication-review.js';

const { dispatch } = vi.hoisted(() => {
  // Serial host setup may have imported the gateway before this protocol mock.
  vi.resetModules();
  return { dispatch: vi.fn() };
});
vi.mock(import('../apps/api/src/local-data-models.js'), () => ({
  localDataGateway: async () => dispatch,
  boundDataGenerationBody: async (_catalog, _principal, _bound, body) => body
}));
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  dispatch.mockReset();
  for (const close of cleanups.splice(0).reverse()) await close();
});
const response = (body: unknown) =>
  new Response(
    JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(body) } }]
    })
  );
const supported = () => ({
  checks: [{ claimId: 'p1/0', verdict: 'supported', sourceQuotes: ['完成12篇'] }]
});
const related = (ids = ['p1/0']) => ({
  checks: ids.map((claimId) => ({
    claimId,
    verdict: 'supported',
    sourceQuotes: ['完成12篇'],
    reason: '来源明确给出完成篇数'
  }))
});
async function world(text = '完成12篇') {
  const root = await mkdtemp(join(tmpdir(), 'keeco-office-review-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  cleanups.push(() => db.close());
  const userId = newEntityId(),
    tenantId = newEntityId(),
    runId = newEntityId();
  const run = {
    id: runId,
    tenantId,
    status: 'running',
    barrier: { active: false },
    input: { prompt: '完成12篇', principal: { subject: { id: userId } } },
    binding: { model: { identifier: 'real-bound-model', routeProtocol: 'openai.chat' } }
  };
  const options = {
    db,
    runs: { getRun: async () => run },
    gateway: async () => ({ catalog: {}, credentials: {} }),
    sources: async () => ['原始材料：完成12篇'],
    guard: async (_run: unknown, action: () => Promise<unknown>) => action()
  };
  const open = () => createLocalOfficePublicationReview(options as never);
  const review = await open();
  const context = {
    source: 'model',
    actor: { tenantId, userId },
    application: { kind: 'agent', principal: { runId } }
  };
  const document = {
    id: newEntityId(),
    version: 2,
    digest: 'saved-bytes-digest',
    format: 'docx',
    metadata: { blocks: [{ blockId: 'p1', text }] }
  };
  const invoke = (callback = review) =>
    callback(context as never, document as never, new AbortController().signal);
  return { db, run, options, context, document, open, invoke };
}

it('persists a verdict for the exact bytes and revalidates the run before cache reuse', async () => {
  const w = await world();
  dispatch.mockResolvedValueOnce(response(supported())).mockResolvedValueOnce(response(related()));
  const first = await w.invoke();
  expect(first).toMatchObject({ documentDigest: w.document.digest });
  expect(await w.invoke(await w.open())).toEqual(first);
  expect(dispatch).toHaveBeenCalledTimes(2);
  w.run.status = 'failed';
  await expect(w.invoke()).rejects.toThrow('身份已失效');
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it('preserves trusted model-less workflow exports without acquiring a model', async () => {
  const w = await world();
  Object.assign(w.run.binding, { model: null });
  await expect(w.invoke()).resolves.toBeUndefined();
  expect(dispatch).not.toHaveBeenCalled();
  w.run.status = 'failed';
  await expect(w.invoke()).rejects.toThrow('身份已失效');
});

it('repairs missing reviewer coverage without asking the writer to change valid content', async () => {
  const w = await world('完成12篇，日期待确认');
  dispatch
    .mockResolvedValueOnce(response(supported()))
    .mockResolvedValueOnce(
      response({ checks: [{ claimId: 'p1/1', verdict: 'explicitly-pending' }] })
    )
    .mockResolvedValueOnce(response(related(['p1/0', 'p1/1'])));
  await expect(w.invoke()).resolves.toMatchObject({ documentDigest: w.document.digest });
  expect(dispatch).toHaveBeenCalledTimes(3);
  const retry = dispatch.mock.calls[1]![0].request.body.messages[1].content;
  expect(JSON.parse(retry).claims).toEqual([
    { claimId: 'p1/1', blockId: 'p1', text: '日期待确认' }
  ]);
});

it('blocks an unsupported clause and caches the specific correction on the same bytes', async () => {
  const w = await world('完成12篇，须在20日前交付剩余工作');
  dispatch.mockResolvedValue(
    response({
      checks: [
        ...supported().checks,
        { claimId: 'p1/1', verdict: 'unsupported', reason: '剩余工作的期限没有来源' }
      ]
    })
  );
  await expect(w.invoke()).rejects.toThrow('剩余工作的期限没有来源');
  await expect(w.invoke(await w.open())).rejects.toThrow('剩余工作的期限没有来源');
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('rejects invented source quotes and records an actionable failure category', async () => {
  const w = await world();
  const bad = supported();
  bad.checks[0]!.sourceQuotes = ['编造的原始材料'];
  dispatch.mockImplementation(async () => response(bad));
  await expect(w.invoke()).rejects.toThrow('草稿已保存');
  const row = (await w.db.query('SELECT state,result FROM office_publication_reviews')).rows[0]!;
  expect(row.state).toBe('interrupted');
  expect(JSON.parse(String(row.result))).toMatchObject({
    failure: 'office_review_evidence_invalid'
  });
});

it('requires the independent relationship check even when all quotes and numbers match', async () => {
  const w = await world();
  dispatch.mockResolvedValueOnce(response(supported())).mockResolvedValueOnce(
    response({
      checks: [{ claimId: 'p1/0', verdict: 'unsupported', reason: '此处角色不符' }]
    })
  );
  await expect(w.invoke()).rejects.toThrow('此处角色不符');
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it('does not reuse a verdict after the saved digest or original source changes', async () => {
  const w = await world();
  dispatch.mockImplementation(async () =>
    response(dispatch.mock.calls.length % 2 ? supported() : related())
  );
  const first = await w.invoke();
  w.document.digest = 'new-saved-bytes';
  const second = await w.invoke();
  w.options.sources = async () => ['新材料：完成12篇'];
  const third = await w.invoke();
  expect(first).not.toEqual(second);
  expect(second).not.toEqual(third);
  expect(dispatch).toHaveBeenCalledTimes(6);
});

it('resumes completed clause batches after a provider interruption and a service restart', async () => {
  const w = await world(Array.from({ length: 25 }, () => '完成12篇').join('，'));
  let unavailable = true;
  dispatch.mockImplementation(async (request) => {
    const payload = JSON.parse(request.request.body.messages[1].content);
    if (payload.candidateEvidence)
      return response(related(payload.claims.map((claim: { claimId: string }) => claim.claimId)));
    if (payload.claims[0].claimId === 'p1/20' && unavailable) throw new Error('transport_down');
    return response({
      checks: payload.claims.map((claim: { claimId: string }) => ({
        claimId: claim.claimId,
        verdict: 'supported',
        sourceQuotes: ['完成12篇']
      }))
    });
  });
  await expect(w.invoke()).rejects.toThrow('草稿已保存');
  const row = (await w.db.query('SELECT state,result FROM office_publication_reviews')).rows[0]!;
  expect(row.state).toBe('interrupted');
  expect(JSON.parse(String(row.result)).checks).toHaveLength(20);
  unavailable = false;
  dispatch.mockClear();
  await expect(w.invoke(await w.open())).resolves.toMatchObject({
    documentDigest: w.document.digest
  });
  const payloads = dispatch.mock.calls.map((call) =>
    JSON.parse(call[0].request.body.messages[1].content)
  );
  expect(
    payloads.filter((payload) => !payload.candidateEvidence).flatMap((payload) => payload.claims)
  ).toHaveLength(5);
  expect(dispatch).toHaveBeenCalledTimes(3);
});

it('splits a slow Word review batch and checks every claim in the same export', async () => {
  const w = await world('完成12篇，完成12篇');
  const review = await w.open();
  const publication = new AbortController();
  const slowBatch = Promise.withResolvers<AbortSignal>();
  const requests = { facts: [] as string[][], relations: [] as string[][] };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  dispatch.mockImplementation(async (request) => {
    const payload = JSON.parse(request.request.body.messages[1].content);
    const ids = payload.claims.map((claim: { claimId: string }) => claim.claimId);
    requests[payload.candidateEvidence ? 'relations' : 'facts'].push(ids);
    if (ids.length === 1) return response(related(ids));
    const signal: AbortSignal = request.request.signal;
    return new Promise<Response>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      slowBatch.resolve(signal);
    });
  });
  const pending = review(w.context as never, w.document as never, publication.signal);
  try {
    const batchSignal = await slowBatch.promise;
    await vi.advanceTimersToNextTimerAsync();
    expect(batchSignal.aborted).toBe(true);
    expect(publication.signal.aborted).toBe(false);
    await expect(pending).resolves.toMatchObject({ documentDigest: w.document.digest });
    expect(requests).toEqual({
      facts: [['p1/0', 'p1/1'], ['p1/0'], ['p1/1']],
      relations: [['p1/0'], ['p1/1']]
    });
  } finally {
    publication.abort();
    await pending.catch(() => {});
  }
});

it('checks every presentation claim in bounded batches in both review passes', async () => {
  const w = await world();
  const text = Array.from({ length: 37 }, () => '完成12篇').join('，');
  Object.assign(w.document, {
    format: 'pptx',
    metadata: { slides: [{ slideId: 'slide1', elements: [{ elementId: 'p1', text }] }] }
  });
  const first: string[] = [],
    second: string[] = [];
  dispatch.mockImplementation(async (request) => {
    const payload = JSON.parse(request.request.body.messages[1].content);
    const ids = payload.claims.map((claim: { claimId: string }) => claim.claimId);
    expect(ids.length).toBeLessThanOrEqual(20);
    (payload.candidateEvidence ? second : first).push(...ids);
    return response(related(ids));
  });
  await expect(w.invoke()).resolves.toMatchObject({ documentDigest: w.document.digest });
  const expected = Array.from({ length: 37 }, (_, i) => 'p1/' + i).sort();
  expect(first.sort()).toEqual(expected);
  expect(second.sort()).toEqual(expected);
});

it('stops repeated infrastructure retries of unchanged bytes after three durable attempts', async () => {
  const w = await world();
  dispatch.mockRejectedValue(new Error('transport_down'));
  for (let attempt = 0; attempt < 3; attempt++)
    await expect(w.invoke(await w.open())).rejects.toThrow('草稿已保存');
  await expect(w.invoke(await w.open())).rejects.toThrow('本次任务不再自动重试');
  expect(dispatch).toHaveBeenCalledTimes(3);
});

it('refuses empty relationship coverage even after the first reviewer accepts every clause', async () => {
  const w = await world();
  dispatch
    .mockResolvedValueOnce(response(supported()))
    .mockImplementation(async () => response({ checks: [] }));
  await expect(w.invoke()).rejects.toThrow('草稿已保存');
  await expect(w.invoke(await w.open())).rejects.toMatchObject({
    reason: 'publication_review_stalled'
  });
  expect(dispatch).toHaveBeenCalledTimes(3);
  const row = (await w.db.query('SELECT state,result FROM office_publication_reviews')).rows[0]!;
  expect(row.state).toBe('interrupted');
  expect(JSON.parse(String(row.result)).failure).toBe('office_review_relation_coverage_invalid');
});

it.each(['truncated', 'schema'])(
  'recovers a %s reviewer response and checks slide cells in row context',
  async (failure) => {
    const w = await world();
    Object.assign(w.document, {
      format: 'pptx',
      metadata: {
        slides: [
          {
            slideId: 's1',
            elements: [
              {
                elementId: 't1',
                text: '',
                cells: [
                  { row: 0, column: 0, text: '成果' },
                  { row: 1, column: 0, text: '完成12篇' }
                ]
              }
            ]
          }
        ]
      }
    });
    const requests = { facts: [] as string[][], relations: [] as string[][] };
    dispatch.mockImplementation(async (request) => {
      const payload = JSON.parse(request.request.body.messages[1].content);
      const ids = payload.claims.map((claim: { claimId: string }) => claim.claimId);
      const pass = payload.candidateEvidence ? 'relations' : 'facts';
      requests[pass].push(ids);
      if (ids.length > 1 && failure === 'schema')
        return response({ checks: [{ verdict: 'arbitrary' }] });
      if (ids.length > 1)
        return new Response(JSON.stringify({ choices: [{ finish_reason: 'length' }] }));
      if (pass === 'relations' && ids[0] === 't1/r1c0/0') {
        expect(payload.claims[0].tableContext.map((cell: { text: string }) => cell.text)).toEqual([
          '成果',
          '完成12篇'
        ]);
      }
      return response(related(ids));
    });
    await expect(w.invoke()).resolves.toMatchObject({ documentDigest: w.document.digest });
    const singles = [['t1/r0c0/0'], ['t1/r1c0/0']];
    expect(requests).toEqual({
      facts: [['t1/r0c0/0', 't1/r1c0/0'], ...singles],
      relations: singles
    });
  }
);

it('resumes the remaining relationship checks and retains an earlier rejection', async () => {
  const w = await world(Array.from({ length: 21 }, () => '完成12篇').join('，'));
  dispatch.mockImplementation(async (request) => {
    const payload = JSON.parse(request.request.body.messages[1].content);
    const ids = payload.claims.map((claim: { claimId: string }) => claim.claimId);
    const checked = related(ids);
    if (payload.candidateEvidence) {
      if (ids.includes('p1/20')) throw new Error('transport_down');
      checked.checks[0]!.verdict = 'unsupported';
      checked.checks[0]!.reason = '需要核对负责人与任务的关系';
    }
    return response(checked);
  });
  await expect(w.invoke()).rejects.toThrow('草稿已保存');
  dispatch.mockReset().mockResolvedValueOnce(response(related(['p1/20'])));
  await expect(w.invoke(await w.open())).rejects.toThrow('需要核对负责人与任务的关系');
  expect(dispatch).toHaveBeenCalledTimes(1);
  const payload = JSON.parse(dispatch.mock.calls[0]![0].request.body.messages[1].content);
  expect(payload.claims.map((c: { claimId: string }) => c.claimId)).toEqual(['p1/20']);
});

it('resumes an interrupted legacy checkpoint across turns of the same session with its original inputs', async () => {
  const w = await world();
  const origin = structuredClone(w.run);
  Object.assign(origin.input, { sessionContext: { sessionId: 'same-session' } });
  Object.assign(w.run.input, { sessionContext: { sessionId: 'same-session' } });
  Object.assign(w.options.runs, {
    getRun: async (id: string) => (id === origin.id ? origin : w.run),
    revalidateSessionRun: async () => ({ ok: true })
  });
  dispatch
    .mockResolvedValueOnce(response(supported()))
    .mockRejectedValueOnce(new Error('deadline'));
  await expect(w.invoke()).rejects.toThrow('草稿已保存');
  // Previous releases only counted attempts and stopped even after saving valid checks.
  await w.db.query(
    "UPDATE office_publication_reviews SET attempts=3,result=json_remove(result,'$.stalledAttempts')"
  );
  const gateway = w.options.gateway;
  w.options.gateway = async () => {
    throw new Error('temporarily offline');
  };
  await expect(w.invoke(await w.open())).rejects.toThrow('草稿已保存');
  const checkpoint = (await w.db.query('SELECT result FROM office_publication_reviews')).rows[0]!;
  expect(JSON.parse(String(checkpoint.result)).checks).toHaveLength(1);
  w.options.gateway = gateway;
  origin.status = 'failed';
  w.run.id = newEntityId();
  w.context.application.principal.runId = w.run.id;
  Object.assign(w.document, { resumeReview: true });
  Object.assign(w.options, {
    sources: async (active: typeof w.run, original = active) => {
      expect(active.id).toBe(w.run.id);
      return original.id === origin.id ? ['原始材料：完成12篇'] : ['继续核验'];
    }
  });
  dispatch.mockReset().mockResolvedValueOnce(response(related()));
  await expect(w.invoke(await w.open())).resolves.toMatchObject({
    documentDigest: w.document.digest
  });
  await expect(w.invoke(await w.open())).resolves.toMatchObject({
    documentDigest: w.document.digest
  });
  expect(dispatch).toHaveBeenCalledTimes(1);
  const payload = JSON.parse(dispatch.mock.calls[0]![0].request.body.messages[1].content);
  expect(payload.candidateEvidence).toHaveLength(1);
  expect(payload.sources).toEqual(['原始材料：完成12篇']);
  expect(
    (await w.db.query('SELECT run_id,state,attempts FROM office_publication_reviews')).rows
  ).toEqual([{ run_id: origin.id, state: 'complete', attempts: 5 }]);
});

it.each(['other session', 'changed sources'])(
  'starts a fresh review after %s',
  async (difference) => {
    const w = await world();
    const origin = structuredClone(w.run);
    Object.assign(origin.input, { sessionContext: { sessionId: 'original-session' } });
    Object.assign(w.run.input, { sessionContext: { sessionId: 'original-session' } });
    Object.assign(w.options.runs, {
      getRun: async (id: string) => (id === origin.id ? origin : w.run),
      revalidateSessionRun: async () => ({ ok: true })
    });
    dispatch
      .mockResolvedValueOnce(response(supported()))
      .mockRejectedValueOnce(new Error('deadline'));
    await expect(w.invoke()).rejects.toThrow('草稿已保存');
    w.run.id = newEntityId();
    w.context.application.principal.runId = w.run.id;
    Object.assign(w.document, { resumeReview: true });
    if (difference === 'other session')
      Object.assign(w.run.input, { sessionContext: { sessionId: 'other-session' } });
    else w.options.sources = async () => ['更新后的原始材料：完成12篇'];
    dispatch
      .mockReset()
      .mockResolvedValueOnce(response(supported()))
      .mockResolvedValueOnce(response(related()));
    await expect(w.invoke(await w.open())).resolves.toMatchObject({
      documentDigest: w.document.digest
    });
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(
      (
        await w.db.query('SELECT run_id,state FROM office_publication_reviews WHERE run_id=?', [
          origin.id
        ])
      ).rows
    ).toEqual([{ run_id: origin.id, state: 'interrupted' }]);
  }
);

it('remembers a truncated batch split even when the next request times out before any verdict', async () => {
  const w = await world('完成12篇，完成12篇');
  dispatch
    .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ finish_reason: 'length' }] })))
    .mockRejectedValue(new Error('timeout'));
  await expect(w.invoke()).rejects.toThrow('草稿已保存');
  dispatch.mockReset().mockImplementation(async (request) => {
    const payload = JSON.parse(request.request.body.messages[1].content);
    expect(payload.claims).toHaveLength(1);
    return response(related([payload.claims[0].claimId]));
  });
  await expect(w.invoke(await w.open())).resolves.toMatchObject({
    documentDigest: w.document.digest
  });
  expect(dispatch).toHaveBeenCalledTimes(4);
});

it('reports checked progress and the first confirmed correction on a timed-out publication', async () => {
  const w = await world(Array.from({ length: 21 }, () => '完成12篇').join('，'));
  const signal = new AbortController();
  let expireWindow = false;
  dispatch.mockImplementation(async (request) => {
    const payload = JSON.parse(request.request.body.messages[1].content);
    const ids = payload.claims.map((claim: { claimId: string }) => claim.claimId);
    if (payload.candidateEvidence && ids.includes('p1/20')) {
      if (!expireWindow) throw new Error('provider disconnected');
      signal.abort(new Error('office: service window exceeded'));
      throw signal.signal.reason;
    }
    const verdicts = related(ids);
    if (payload.candidateEvidence) {
      verdicts.checks[0]!.verdict = 'unsupported';
      verdicts.checks[0]!.reason = '原材料没有建立负责人关系，请补充责任分工表。';
    }
    return response(verdicts);
  });
  await expect(w.invoke()).rejects.toThrow('草稿已保存');
  expireWindow = true;
  await expect(
    (await w.open())(w.context as never, w.document as never, signal.signal)
  ).rejects.toMatchObject({
    reason: 'publication_review_timeout',
    message: expect.stringMatching(/21 条初核、20 条复核[\s\S]*请补充责任分工表/)
  });
});

it('keeps valid verdicts and repairs only an invalid relationship under short review labels', async () => {
  const w = await world('完成12篇，完成12篇');
  const blockId = newEntityId();
  w.document.metadata.blocks[0]!.blockId = blockId;
  const batches: string[][] = [];
  dispatch.mockImplementation(async (request) => {
    const payload = JSON.parse(request.request.body.messages[1].content);
    const ids = payload.claims.map((c: { claimId: string }) => c.claimId);
    batches.push(ids);
    const reviewed = related(ids);
    if (payload.candidateEvidence && ids.length === 2) reviewed.checks[1]!.reason = '';
    return response(reviewed);
  });
  await expect(w.invoke()).resolves.toMatchObject({ documentDigest: w.document.digest });
  expect(batches).toEqual([batches[0], batches[0], [batches[0]![1]]]);
  expect(batches[0]![0]!.length).toBeLessThan(16);
  const stored = (await w.db.query('SELECT result FROM office_publication_reviews')).rows[0]!;
  expect(JSON.parse(String(stored.result)).reviewedBlockIds).toEqual([blockId]);
});

it('never retries a spent budget in the same run or promotes partial review to publication', async () => {
  const w = await world();
  dispatch
    .mockResolvedValueOnce(response(supported()))
    .mockRejectedValueOnce(new GoalModelBudgetError('auxiliary_model_calls_exhausted'));
  await expect(w.invoke()).rejects.toMatchObject({ reason: 'publication_review_stalled' });
  await expect(w.invoke(await w.open())).rejects.toMatchObject({
    reason: 'publication_review_stalled'
  });
  expect(dispatch).toHaveBeenCalledTimes(2);
  const row = (await w.db.query('SELECT state,result FROM office_publication_reviews')).rows[0]!;
  expect(row.state).toBe('interrupted');
  expect(JSON.parse(String(row.result))).toMatchObject({
    failure: 'office_review_budget_exhausted',
    checks: [{ claimId: 'p1/0' }],
    relations: []
  });
});

it('keeps source identity anchored in original bytes while omitting plain layout from review', async () => {
  const w = await world();
  const data = {
    format: 'pptx',
    text: '成果\n完成12篇',
    coverage: 'complete',
    structure: {
      slides: [{ elements: [{ text: '完成12篇', geometry: [0, 0] }] }]
    }
  };
  const text = JSON.stringify(data);
  Object.assign(w.options, { sources: async () => [text, { attachment: JSON.stringify(data) }] });
  dispatch.mockImplementation(async (request) => {
    const { sources } = JSON.parse(request.request.body.messages[1].content);
    expect(sources[0]).toBe(text);
    expect(sources[1]).toBe(data.text);
    return response(related());
  });
  const first = await w.invoke();
  data.structure.slides[0]!.elements[0]!.geometry[0] = 1;
  expect(await w.invoke()).not.toEqual(first);
  expect(dispatch).toHaveBeenCalledTimes(4);
});

it('preserves the identity of a non-factual claim through independent review', async () => {
  const w = await world('项目概况，完成12篇');
  dispatch.mockImplementation(async (request) => {
    const payload = JSON.parse(request.request.body.messages[1].content);
    const factual = related(['p1/1']).checks[0]!;
    if (!payload.candidateEvidence)
      return response({ checks: [{ claimId: 'p1/0', verdict: 'section-label' }, factual] });
    expect(payload.candidateEvidence).toEqual([
      { claimId: 'p1/0', sourceQuotes: [] },
      { claimId: 'p1/1', sourceQuotes: ['完成12篇'] }
    ]);
    return response({
      checks: [{ claimId: 'p1/0', verdict: 'non-factual', reason: '栏目标题' }, factual]
    });
  });
  await expect(w.invoke()).resolves.toMatchObject({ documentDigest: w.document.digest });
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it('packs short independently sourced clauses and runs both checks before either finishes', async () => {
  const w = await world();
  const blocks = Array.from({ length: 16 }, (_, i) => ({
    blockId: 'p' + i,
    text: '累计：完成12篇'
  }));
  w.document.metadata.blocks = blocks;
  const both = Promise.withResolvers<void>();
  const requests: string[][] = [];
  dispatch.mockImplementation(async (request) => {
    const payload = JSON.parse(request.request.body.messages[1].content);
    expect(payload.complete).toBe(true);
    expect(payload.blocks).toBeUndefined();
    const ids = payload.claims.map((c: { claimId: string }) => c.claimId);
    requests.push(ids);
    if (payload.candidateEvidence) {
      expect(payload.candidateEvidence[0].sourceQuotes).toEqual(['完成12篇']);
      both.resolve();
    }
    await both.promise;
    return response(related(ids));
  });
  await expect(w.invoke()).resolves.toMatchObject({ documentDigest: w.document.digest });
  const ids = blocks.map((b) => b.blockId + '/0');
  expect(requests).toEqual([ids, ids]);
});

it('retains an independently completed relationship rejection across an interrupted initial audit', async () => {
  const w = await world();
  w.document.metadata.blocks = [
    { blockId: 'p1', text: '完成12篇' },
    { blockId: 'p2', text: '验收：完成12篇' }
  ];
  const ids = ['p1/0', 'p2/0'];
  const rejection = related(ids);
  rejection.checks[1]!.verdict = 'unsupported';
  rejection.checks[1]!.reason = '没有验收依据';
  dispatch.mockImplementation(async (request) => {
    const payload = JSON.parse(request.request.body.messages[1].content);
    if (payload.candidateEvidence) return response(rejection);
    throw new Error('offline');
  });
  await expect(w.invoke()).rejects.toThrow('草稿已保存');
  dispatch.mockReset().mockResolvedValueOnce(response(related(ids)));
  await expect(w.invoke(await w.open())).rejects.toThrow('没有验收依据');
  expect(dispatch).toHaveBeenCalledTimes(1);
});
