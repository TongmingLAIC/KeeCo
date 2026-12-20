import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine } from '@keeco/storage/driver';
import {
  CONSTRUCTION_CANCELLED,
  CONSTRUCTION_WAITING_APPROVAL,
  CONSTRUCTION_PROMPT_MAX_RUNES,
  EXTERNAL_CONSTRUCTION_FAILED,
  ConversionError,
  ConversionService,
  ConstructionSignal,
  InMemoryConversionAuditLog,
  InMemoryConversionStore,
  MemoryConversionTransactor,
  SqlConversionStore,
  authoringMCPAllowlist,
  authoringMCPIdentity,
  authoringPluginKey,
  bindingRef,
  compileRoute,
  constructionPrompt,
  conversionCreateIdempotencyKey,
  conversionProductName,
  conversionSkillKey,
  createConversionPlugin,
  createToolName,
  evaluateReplay,
  experienceConstructionPrompt,
  encodeExperienceJson,
  experiencePrompt,
  goJsonTime,
  extractSkillCandidate,
  isValidExperience,
  parseCreateIdempotencyKey,
  parseTargetKind,
  replayCandidate,
  describeReplayEvidence,
  sealExperience,
  sourcePrompt,
  type ConversionActor,
  type ConversionJob,
  type ConversionServiceDeps,
  type CreateJobCommand,
  type ExperienceSnapshot,
  type SkillCandidate
} from '@keeco/conversion';

/**
 * P21e domain/service tests on the in-memory stack: lifecycle, idempotency,
 * lease-based recovery, cancel convergence, experience sealing (pinned to a
 * legacy-Go digest vector), candidate distillation/replay, transactional
 * audit, and plugin lifecycle. No database involved.
 */

const FIXED_NOW = new Date('2026-01-01T00:00:00Z');
const ACTOR: ConversionActor = { tenantId: 'tenant-1', userId: 'user-1' };

const fixture = JSON.parse(
  readFileSync('tests/fixtures/conversion/experience-snapshot.json', 'utf8')
) as {
  input: Omit<ExperienceSnapshot, 'version' | 'id' | 'digest' | 'acceptance'> & {
    acceptance: Omit<ExperienceSnapshot['acceptance'], 'occurredAt'> & { occurredAt: string };
  };
  expected: { id: string; digest: string };
};

function fixtureSnapshot(): ExperienceSnapshot {
  return sealExperience({
    ...structuredClone(fixture.input),
    version: 0,
    id: '',
    digest: '',
    acceptance: {
      ...fixture.input.acceptance,
      occurredAt: new Date(fixture.input.acceptance.occurredAt)
    }
  } as ExperienceSnapshot);
}

interface Harness {
  service: ConversionService;
  store: InMemoryConversionStore;
  audit: InMemoryConversionAuditLog;
  started: Array<{ commandId: string; requestKey: string; message: string; agentId: string }>;
  cancelled: string[];
}

function makeHarness(over: Partial<ConversionServiceDeps> = {}): Harness {
  const store = new InMemoryConversionStore();
  const audit = new InMemoryConversionAuditLog();
  const started: Harness['started'] = [];
  const cancelled: string[] = [];
  const deps: ConversionServiceDeps = {
    store,
    transactor: new MemoryConversionTransactor(),
    audit,
    sources: null,
    experience: null,
    native: null,
    constructionAgents: {
      resolve: async () => ({
        agentId: 'agent-constructor',
        grantId: 'grant-1',
        route: '',
        bindingRef: ''
      })
    },
    collaboration: {
      start: async (start) => {
        started.push({
          commandId: start.commandId,
          requestKey: start.requestKey,
          message: start.message,
          agentId: start.agentId
        });
        return { collaborationId: 'col-1', runId: 'run-1' };
      }
    },
    canceller: {
      cancel: async (_t, _u, runId) => {
        cancelled.push(runId);
      }
    },
    receipts: null,
    products: null,
    now: () => FIXED_NOW,
    newId: () => 'job-fixed-id',
    instanceId: 'test-instance',
    ...over
  };
  return { service: new ConversionService(deps), store, audit, started, cancelled };
}

function createCommand(over: Partial<CreateJobCommand> = {}): CreateJobCommand {
  return {
    targetKind: 'agent',
    prompt: '把费用报销流程做成一个智能体',
    attachmentIds: [],
    sandboxId: '',
    serviceName: '',
    idempotencyKey: '',
    experience: null,
    ...over
  };
}

const err = async (work: () => Promise<unknown>): Promise<ConversionError> => {
  try {
    await work();
  } catch (error) {
    expect(error).toBeInstanceOf(ConversionError);
    return error as ConversionError;
  }
  throw new Error('expected a ConversionError');
};

describe('experience sealing (legacy digest vector)', () => {
  it('reproduces the legacy Go SealExperience digest byte-exactly', () => {
    const sealed = fixtureSnapshot();
    expect(sealed.id).toBe(fixture.expected.id);
    expect(sealed.digest).toBe(fixture.expected.digest);
    expect(sealed.version).toBe(1);
    expect(isValidExperience(sealed)).toBe(true);
  });

  it('formats whole-second UTC timestamps without a dangling dot in goJsonTime and encoded snapshots', () => {
    expect(goJsonTime(new Date('2026-01-02T03:04:05.000Z'))).toBe('"2026-01-02T03:04:05Z"');
    expect(goJsonTime(new Date('2026-01-02T03:04:05.600Z'))).toBe('"2026-01-02T03:04:05.6Z"');
    expect(goJsonTime(new Date('2026-01-02T03:04:05.060Z'))).toBe('"2026-01-02T03:04:05.06Z"');
    expect(goJsonTime(new Date('2026-01-02T03:04:05.678Z'))).toBe('"2026-01-02T03:04:05.678Z"');

    const wholeSecond = sealExperience({
      ...fixtureSnapshot(),
      acceptance: {
        ...fixtureSnapshot().acceptance,
        occurredAt: new Date('2026-01-02T03:04:05.000Z')
      }
    });
    const encoded = encodeExperienceJson(wholeSecond, 'camel');
    const parsed = JSON.parse(encoded) as { acceptance: { occurredAt: string } };
    expect(parsed.acceptance.occurredAt).toBe('2026-01-02T03:04:05Z');
    const roundTripped = new Date(parsed.acceptance.occurredAt);
    expect(Number.isNaN(roundTripped.getTime())).toBe(false);
    expect(
      isValidExperience({
        ...wholeSecond,
        acceptance: { ...wholeSecond.acceptance, occurredAt: roundTripped }
      })
    ).toBe(true);
  });

  it('detects tampering and rejects incomplete evidence', () => {
    const sealed = fixtureSnapshot();
    expect(isValidExperience({ ...sealed, title: `${sealed.title}改` })).toBe(false);
    const incomplete = {
      ...fixtureSnapshot(),
      acceptance: { ...fixtureSnapshot().acceptance, summary: '  ' }
    };
    expect(() => sealExperience(incomplete)).toThrow('incomplete experience evidence');
  });

  it('embeds the sealed snapshot into the experience prompts as inert data', () => {
    const sealed = fixtureSnapshot();
    const prompt = experiencePrompt('需求', sealed);
    expect(prompt).toContain('请以以下已验收事项为来源生成技能草稿');
    expect(prompt).toContain(
      '"Digest":"sha256:cd5eb6a84c65bbff495f24570a623c64ab551872e9c06d7f675a3cd375cdcb49"'
    );
    expect(prompt).toContain('费用报销治理 \\u003cv2\\u003e \\u0026 复核');
    const construction = experienceConstructionPrompt('需求', 'job-abc', sealed);
    expect(construction).toContain(`key 必须为 ${conversionSkillKey('job-abc')}`);
    expect(construction).toContain(`sourceRef 必须为 ${sealed.id}`);
    expect(construction).toContain(`sourceDigest 必须为 ${sealed.digest}`);
    expect(experienceConstructionPrompt('需求', 'job-abc', null)).toBe(
      constructionPrompt('skill', '需求', 'job-abc')
    );
  });
});

describe('identity and route policy', () => {
  it('parses create idempotency keys with the legacy character set', () => {
    expect(parseCreateIdempotencyKey('  ')).toBe('');
    expect(parseCreateIdempotencyKey('experience-skill:0123ab_CD')).toBe(
      'experience-skill:0123ab_CD'
    );
    expect(parseCreateIdempotencyKey('has space')).toBeNull();
    expect(parseCreateIdempotencyKey('x'.repeat(129))).toBeNull();
  });

  it('derives deterministic product identities', () => {
    expect(conversionCreateIdempotencyKey('job-1')).toBe('conversion:job-1');
    expect(conversionCreateIdempotencyKey(' ')).toBe('');
    expect(conversionSkillKey('JOB-Ab_c-12')).toBe('cvt-jobabc12');
    expect(conversionSkillKey('---')).toBe('cvt-skill');
    expect(conversionSkillKey('a'.repeat(60)).length).toBe(48);
    expect(conversionProductName('  标题一行\n第二行')).toBe('标题一行');
    expect(conversionProductName(`${'长'.repeat(100)}\n`)).toBe('长'.repeat(80));
    expect(conversionProductName('\n')).toBe('转化产物');
    expect(createToolName('skill')).toBe('create_skill');
  });

  it('compiles the sealed route decision from verified request facts', () => {
    expect(compileRoute('', '')).toEqual({
      route: 'platform_native',
      reasonCode: 'simple_structured_prompt',
      policyRevisionId: 'conversion-route.tlaic.io/v1',
      policyDigest: 'sha256:conversion-route-v1',
      agentSlotBindingRef: ''
    });
    expect(compileRoute('sandbox-1', '').route).toBe('external_workspace');
    expect(compileRoute('', 'svc').reasonCode).toBe('pinned_workspace_endpoint');
    expect(bindingRef('g', 'a', '', 'platform_native')).toBe('g|a||platform_native');
  });

  it('pins exactly one authoring plugin and MCP identity per kind', () => {
    expect(authoringPluginKey('agent')).toBe('agent_authoring');
    expect(authoringPluginKey('skill')).toBe('plugin_authoring');
    expect(authoringPluginKey('workflow')).toBe('workflow_authoring');
    expect(authoringPluginKey('plugin')).toBe('package_authoring');
    expect(authoringMCPIdentity('skill')).toBe('skills-admin');
    expect(authoringMCPAllowlist('workflow')).toEqual(['mcp:workflow-authoring:*']);
  });

  it('builds the construction brief with pinned write-back identity', () => {
    const brief = constructionPrompt('agent', '做一个报销智能体', 'job-1');
    expect(brief).toContain('create_agent');
    expect(brief).toContain('必须把 idempotencyKey 设为 conversion:job-1');
    expect(brief).toContain('用户需求：\n做一个报销智能体');
    const prompt = '长'.repeat(CONSTRUCTION_PROMPT_MAX_RUNES);
    expect(Array.from(constructionPrompt('agent', prompt, 'j')).length).toBe(
      CONSTRUCTION_PROMPT_MAX_RUNES
    );
    expect(parseTargetKind('skill')).toBe('skill');
    expect(parseTargetKind('page')).toBeNull();
  });
});

describe('source prompt assembly', () => {
  const doc = {
    id: 'att-1',
    name: '制度.pdf',
    mediaType: 'application/pdf',
    contentDigest: 'sha256:source',
    content: readFileSync('tests/fixtures/conversion/source-policy.md', 'utf8'),
    contextTruncated: false
  };

  it('splices owner-checked sources with digest and media type', () => {
    const prompt = sourcePrompt('建立费用报销治理能力', [doc]);
    expect(prompt).toContain('来源资料（已由平台校验归属与内容摘要）：');
    expect(prompt).toContain('--- 来源：制度.pdf');
    expect(prompt).toContain('内容摘要：sha256:source');
    expect(prompt).toContain('报销申请应经过直属负责人和财务复核。');
  });

  it('rejects empty, oversized and unusable source sets', () => {
    expectSyncErrorCode(() => sourcePrompt('x', []), 'conversion_source_invalid');
    expectSyncErrorCode(
      () =>
        sourcePrompt(
          'x',
          Array.from({ length: 13 }, (_, i) => ({ ...doc, id: `a${i}` }))
        ),
      'conversion_source_invalid'
    );
    expectSyncErrorCode(
      () => sourcePrompt('x', [{ ...doc, content: '  ' }]),
      'conversion_source_invalid'
    );
    expectSyncErrorCode(
      () => sourcePrompt('x', [{ ...doc, content: '字'.repeat(CONSTRUCTION_PROMPT_MAX_RUNES) }]),
      'conversion_source_too_large'
    );
  });

  it('notes platform-truncated source ranges', () => {
    const prompt = sourcePrompt('x', [{ ...doc, contextTruncated: true }]);
    expect(prompt).toContain('本次使用平台提取的有效范围');
  });
});

function expectSyncErrorCode(work: () => unknown, code: string): void {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(ConversionError);
    expect((error as ConversionError).code).toBe(code);
    return;
  }
  throw new Error(`expected a ConversionError with code ${code}`);
}

describe('service: create validation and wiring honesty', () => {
  it('rejects anonymous callers and missing persistence', async () => {
    const { service } = makeHarness();
    expect(
      (await err(() => service.create({ tenantId: '', userId: '' }, createCommand()))).code
    ).toBe('authentication_required');
    const bare = new ConversionService({
      store: null,
      transactor: null,
      audit: null,
      sources: null,
      experience: null,
      native: null,
      constructionAgents: null,
      collaboration: null,
      canceller: null,
      receipts: null,
      products: null
    });
    expect((await err(() => bare.create(ACTOR, createCommand()))).code).toBe(
      'conversion_unavailable'
    );
  });

  it('rejects mutations without transactional audit before any side effect', async () => {
    const store = new InMemoryConversionStore();
    const service = new ConversionService({
      store,
      transactor: null,
      audit: null,
      sources: null,
      experience: null,
      native: null,
      constructionAgents: null,
      collaboration: null,
      canceller: null,
      receipts: null,
      products: null,
      now: () => FIXED_NOW
    });
    expect((await err(() => service.create(ACTOR, createCommand()))).code).toBe(
      'conversion_unavailable'
    );
    await expect(store.listJobs('tenant-1', 'user-1', 50)).resolves.toEqual([]);
  });

  it('validates target kind and prompt like the legacy handler', async () => {
    const { service } = makeHarness();
    expect(
      (await err(() => service.create(ACTOR, createCommand({ targetKind: 'page' })))).code
    ).toBe('conversion_target_kind_invalid');
    expect((await err(() => service.create(ACTOR, createCommand({ prompt: '  ' })))).code).toBe(
      'conversion_prompt_invalid'
    );
    expect(
      (await err(() => service.create(ACTOR, createCommand({ prompt: '字'.repeat(65537) })))).code
    ).toBe('conversion_prompt_invalid');
    expect(
      (await err(() => service.create(ACTOR, createCommand({ idempotencyKey: 'bad key' })))).code
    ).toBe('conversion_idempotency_key_invalid');
  });

  it('fails attachments without a source authority and propagates resolver errors', async () => {
    const { service } = makeHarness();
    expect(
      (await err(() => service.create(ACTOR, createCommand({ attachmentIds: ['att-1'] })))).code
    ).toBe('conversion_source_unavailable');
    const broken = makeHarness({
      sources: {
        resolve: async () => {
          throw new ConversionError(
            'forbidden',
            'conversion_source_invalid',
            '来源资料无法用于能力转化。'
          );
        }
      }
    });
    expect(
      (await err(() => broken.service.create(ACTOR, createCommand({ attachmentIds: ['att-1'] }))))
        .kind
    ).toBe('forbidden');
  });

  it('refuses to create when no construction collaboration is bound', async () => {
    const { service } = makeHarness({ constructionAgents: null, collaboration: null });
    expect((await err(() => service.create(ACTOR, createCommand()))).code).toBe(
      'conversion_collaboration_unbound'
    );
    expect(
      (
        await err(() =>
          makeHarness({
            constructionAgents: {
              resolve: async () => ({ agentId: '', grantId: '', route: '', bindingRef: '' })
            }
          }).service.create(ACTOR, createCommand())
        )
      ).code
    ).toBe('workspace_session_unbound');
    expect(
      (
        await err(() =>
          makeHarness({
            constructionAgents: {
              resolve: async () => ({
                agentId: 'a',
                grantId: 'g',
                route: 'external_workspace',
                bindingRef: ''
              })
            }
          }).service.create(ACTOR, createCommand())
        )
      ).code
    ).toBe('conversion_route_drift');
  });
});

describe('service: lifecycle, idempotency and audit', () => {
  it('creates a waiting_product job with the sealed route and audit', async () => {
    const { service, store, audit, started } = makeHarness();
    const job = await service.create(ACTOR, createCommand());
    expect(job.status).toBe('waiting_product');
    expect(job.collaborationId).toBe('col-1');
    expect(job.runId).toBe('run-1');
    expect(job.route).toBe('platform_native');
    expect(job.reasonCode).toBe('simple_structured_prompt');
    expect(job.policyDigest).toBe('sha256:conversion-route-v1');
    expect(job.agentSlotBindingRef).toBe('grant-1|agent-constructor||platform_native');
    expect(job.authoringPluginKey).toBe('agent_authoring');
    expect(started).toHaveLength(1);
    expect(started[0]!.commandId).toBe('conversion-start:job-fixed-id');
    expect(started[0]!.requestKey).toBe('conversion-run:job-fixed-id');
    expect(started[0]!.message).toContain('用户需求：\n把费用报销流程做成一个智能体');
    const persisted = await store.getJob('tenant-1', job.id);
    expect(persisted.status).toBe('waiting_product');
    expect(audit.entries.map((entry) => entry.action)).toEqual([
      'conversion.job.create',
      'conversion.job.start'
    ]);
  });

  it('marks the job failed when the construction start fails', async () => {
    const { service, store, audit } = makeHarness({
      collaboration: {
        start: async () => {
          throw new ConversionError(
            'unavailable',
            'workspace_session_unbound',
            '工作区会话尚未绑定。'
          );
        }
      }
    });
    const error = await err(() => service.create(ACTOR, createCommand()));
    expect(error.code).toBe('workspace_session_unbound');
    const job = await store.getJob('tenant-1', 'job-fixed-id');
    expect(job.status).toBe('failed');
    expect(job.lastError).toBe('工作区会话尚未绑定。');
    expect(audit.entries.map((entry) => entry.action)).toEqual([
      'conversion.job.create',
      'conversion.job.fail'
    ]);
  });

  it('replays identical idempotent creates and conflicts divergent ones', async () => {
    const { service, audit } = makeHarness();
    const first = await service.create(ACTOR, createCommand({ idempotencyKey: 'k-1' }));
    const replay = await service.create(ACTOR, createCommand({ idempotencyKey: 'k-1' }));
    expect(replay.id).toBe(first.id);
    expect(audit.entries).toHaveLength(2); // one create + one start, no second insert
    const divergent = await err(() =>
      service.create(ACTOR, createCommand({ idempotencyKey: 'k-1', prompt: '别的需求' }))
    );
    expect(divergent.code).toBe('conversion_idempotency_conflict');
    expect(divergent.kind).toBe('conflict');
  });

  it('rolls the create back when the audit write fails', async () => {
    const store = new InMemoryConversionStore();
    const service = new ConversionService({
      store,
      transactor: new MemoryConversionTransactor(),
      audit: {
        record: async () => {
          throw new Error('audit backend down');
        }
      },
      sources: null,
      experience: null,
      native: null,
      constructionAgents: {
        resolve: async () => ({
          agentId: 'agent-constructor',
          grantId: 'grant-1',
          route: '',
          bindingRef: ''
        })
      },
      collaboration: { start: async () => ({ collaborationId: 'col-1', runId: 'run-1' }) },
      canceller: null,
      receipts: null,
      products: null,
      now: () => FIXED_NOW,
      newId: () => 'job-fixed-id'
    });
    await expect(service.create(ACTOR, createCommand())).rejects.toMatchObject({
      code: 'conversion_job_write'
    });
    await expect(store.getJob('tenant-1', 'job-fixed-id')).rejects.toMatchObject({
      code: 'conversion_job_not_found'
    });
  });

  it('completes a native skill build with a verified draft receipt', async () => {
    const built: string[] = [];
    const { service, store, audit, started } = makeHarness({
      constructionAgents: null,
      collaboration: null,
      native: {
        supports: (kind) => kind === 'skill',
        build: async (_t, _u, job) => {
          built.push(job.id);
          return {
            kind: 'skill',
            id: 'skill-1',
            name: '报销',
            revision: 'draft:1',
            definitionDigest: `sha256:${'a'.repeat(64)}`
          };
        }
      }
    });
    const job = await service.create(ACTOR, createCommand({ targetKind: 'skill' }));
    expect(job.status).toBe('waiting_product');
    expect(started).toHaveLength(0);
    await service.sweepOnce();
    expect(built).toEqual([job.id]);
    const completed = await store.getJob('tenant-1', job.id);
    expect(completed.status).toBe('completed');
    expect(completed.productId).toBe('skill-1');
    expect(completed.writeReceipt.operationId).toBe(`conversion-write:${job.id}`);
    expect(completed.writeReceipt.idempotencyKey).toBe(conversionSkillKey(job.id));
    expect(audit.entries.map((entry) => entry.action)).toEqual([
      'conversion.job.create',
      'conversion.job.start',
      'conversion.job.complete'
    ]);
  });

  it('fails a native build whose skill result is not a verifiable draft', async () => {
    const { service, store } = makeHarness({
      constructionAgents: null,
      collaboration: null,
      native: {
        supports: () => true,
        build: async () => ({
          kind: 'skill',
          id: 'skill-1',
          name: 'x',
          revision: 'published:3',
          definitionDigest: 'short'
        })
      }
    });
    const job = await service.create(ACTOR, createCommand({ targetKind: 'skill' }));
    await service.sweepOnce();
    const failed = await store.getJob('tenant-1', job.id);
    expect(failed.status).toBe('failed');
    expect(failed.lastError).toBe('生成结果未形成可核对的草稿。');
  });
});

describe('service: refresh, cancel and convergence', () => {
  async function startedJob(harness: Harness): Promise<ConversionJob> {
    return harness.service.create(ACTOR, createCommand());
  }

  it('merges external receipts once and never rewrites history', async () => {
    let call = 0;
    const harness = makeHarness({
      receipts: {
        observe: async () => {
          call += 1;
          return call === 1
            ? { taskId: 'task-1', queueId: 'q', runId: 'ext-run', traceId: '' }
            : { taskId: 'task-2', queueId: 'q2', runId: 'ext-run-2', traceId: 't' };
        }
      }
    });
    const job = await startedJob(harness);
    const first = await harness.service.getJob(ACTOR, job.id);
    expect(first.externalExecution).toEqual({
      taskId: 'task-1',
      queueId: 'q',
      runId: 'ext-run',
      traceId: ''
    });
    const second = await harness.service.getJob(ACTOR, job.id);
    expect(second.externalExecution.taskId).toBe('task-1');
    expect(second.externalExecution.runId).toBe('ext-run');
  });

  it('completes from the bound product lookup with the write receipt', async () => {
    const harness = makeHarness({
      products: {
        lookupBound: async () => ({
          kind: 'agent',
          id: 'agent-draft-1',
          name: '报销智能体',
          revision: 'draft:2',
          definitionDigest: `sha256:${'b'.repeat(64)}`
        }),
        backfill: async () => {
          throw new Error('unused');
        }
      }
    });
    const job = await startedJob(harness);
    const refreshed = await harness.service.getJob(ACTOR, job.id);
    expect(refreshed.status).toBe('completed');
    expect(refreshed.productId).toBe('agent-draft-1');
    expect(refreshed.writeReceipt.idempotencyKey).toBe(`conversion:${job.id}`);
  });

  it('waits while the product is not written yet and fails on lookup failure', async () => {
    const waiting = makeHarness({
      products: {
        lookupBound: async () => null,
        backfill: async () => {
          throw new Error('unused');
        }
      }
    });
    const job = await startedJob(waiting);
    expect((await waiting.service.getJob(ACTOR, job.id)).status).toBe('waiting_product');

    const broken = makeHarness({
      products: {
        lookupBound: async () => {
          throw new ConversionError(
            'unavailable',
            'conversion_product_unavailable',
            '产物目录暂不可用。'
          );
        },
        backfill: async () => {
          throw new Error('unused');
        }
      }
    });
    const brokenJob = await startedJob(broken);
    const error = await err(() => broken.service.getJob(ACTOR, brokenJob.id));
    expect(error.code).toBe('conversion_product_unavailable');
    expect((await broken.store.getJob('tenant-1', brokenJob.id)).status).toBe('failed');
  });

  it('ignores generic observer errors and converges waiting_approval', async () => {
    const harness = makeHarness({
      receipts: {
        observe: async () => {
          throw new ConstructionSignal(CONSTRUCTION_WAITING_APPROVAL);
        }
      }
    });
    const job = await startedJob(harness);
    expect((await harness.service.getJob(ACTOR, job.id)).status).toBe('waiting_approval');

    const generic = makeHarness({
      receipts: {
        observe: async () => {
          throw new Error('receipt backend flapped');
        }
      }
    });
    const genericJob = await startedJob(generic);
    expect((await generic.service.getJob(ACTOR, genericJob.id)).status).toBe('waiting_product');
  });

  it('cancel is a no-op on terminal jobs and immediate without a run', async () => {
    const harness = makeHarness();
    const job = await startedJob(harness);
    const cancelled = await harness.service.cancel(ACTOR, job.id);
    expect(cancelled.status).toBe('cancelling');
    expect(harness.cancelled).toEqual(['run-1']);
    // Legacy parity: cancelling is not terminal, so a repeated cancel re-issues
    // the cancel command (the collaboration authority dedupes it).
    const again = await harness.service.cancel(ACTOR, job.id);
    expect(again.status).toBe('cancelling');
    expect(harness.cancelled).toHaveLength(2);

    const nativeHarness = makeHarness({
      constructionAgents: null,
      collaboration: null,
      native: {
        supports: () => true,
        build: async () => ({
          kind: 'skill',
          id: 's',
          name: 'n',
          revision: 'draft:1',
          definitionDigest: `sha256:${'a'.repeat(64)}`
        })
      }
    });
    const nativeJob = await nativeHarness.service.create(
      ACTOR,
      createCommand({ targetKind: 'skill' })
    );
    const immediate = await nativeHarness.service.cancel(ACTOR, nativeJob.id);
    expect(immediate.status).toBe('cancelled');
  });

  it('converges cancelling via the receipt observer, never by assumption', async () => {
    const harness = makeHarness({
      receipts: {
        observe: async () => {
          throw new ConstructionSignal(CONSTRUCTION_CANCELLED);
        }
      }
    });
    const job = await startedJob(harness);
    await harness.service.cancel(ACTOR, job.id);
    const converged = await harness.service.getJob(ACTOR, job.id);
    expect(converged.status).toBe('cancelled');

    const failedWhileCancelling = makeHarness({
      receipts: {
        observe: async () => {
          throw new ConstructionSignal(EXTERNAL_CONSTRUCTION_FAILED);
        }
      }
    });
    const other = await startedJob(failedWhileCancelling);
    await failedWhileCancelling.service.cancel(ACTOR, other.id);
    expect((await failedWhileCancelling.service.getJob(ACTOR, other.id)).status).toBe('cancelled');
  });

  it('maps external construction failure to a failed job with the record kept', async () => {
    const harness = makeHarness({
      receipts: {
        observe: async () => {
          throw new ConstructionSignal(EXTERNAL_CONSTRUCTION_FAILED);
        }
      }
    });
    const job = await startedJob(harness);
    const error = await err(() => harness.service.getJob(ACTOR, job.id));
    expect(error.code).toBe('conversion_execution_failed');
    expect((await harness.store.getJob('tenant-1', job.id)).status).toBe('failed');
  });

  it('hides other owners jobs and keeps list visibility honest', async () => {
    const harness = makeHarness();
    await startedJob(harness);
    await expect(harness.service.getJob(ACTOR, 'missing')).rejects.toMatchObject({
      code: 'conversion_job_not_found'
    });
    await expect(
      harness.service.getJob({ tenantId: 'tenant-1', userId: 'user-2' }, 'job-fixed-id')
    ).rejects.toMatchObject({ code: 'conversion_job_not_found' });
    const list = await harness.service.listJobs(ACTOR, 0);
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe('job-fixed-id');
    expect(await harness.service.listJobs({ tenantId: 'tenant-1', userId: 'user-2' }, 50)).toEqual(
      []
    );
  });
});

describe('service: experience-backed creation', () => {
  function experienceHarness(resolve: (matterId: string) => ExperienceSnapshot): Harness {
    return makeHarness({
      experience: { resolve: async (_t, _u, matterId) => resolve(matterId) }
    });
  }

  it('previews a sealed snapshot and rejects broken evidence', async () => {
    const snapshot = fixtureSnapshot();
    const harness = experienceHarness(() => snapshot);
    const preview = await harness.service.previewExperience(ACTOR, 'matter-9');
    expect(preview.digest).toBe(fixture.expected.digest);
    await expect(harness.service.previewExperience(ACTOR, '')).rejects.toMatchObject({
      code: 'conversion_experience_invalid'
    });
    const wrongOwner = experienceHarness(() => ({ ...snapshot, ownerUserId: 'user-2' }));
    await expect(wrongOwner.service.previewExperience(ACTOR, 'matter-9')).rejects.toMatchObject({
      code: 'conversion_experience_invalid',
      kind: 'unavailable'
    });
    const missing = makeHarness({ experience: null });
    await expect(missing.service.previewExperience(ACTOR, 'matter-9')).rejects.toMatchObject({
      code: 'conversion_experience_unavailable'
    });
  });

  it('requires skill kind, digest format and a retry key for experience jobs', async () => {
    const snapshot = fixtureSnapshot();
    const harness = experienceHarness(() => snapshot);
    const bad: CreateJobCommand = createCommand({
      experience: { matterId: 'matter-9', expectedDigest: snapshot.digest }
    });
    expect((await err(() => harness.service.create(ACTOR, bad))).code).toBe(
      'conversion_experience_invalid'
    );
    expect(
      (
        await err(() =>
          harness.service.create(
            ACTOR,
            createCommand({
              targetKind: 'skill',
              experience: { matterId: 'matter-9', expectedDigest: 'md5:xyz' }
            })
          )
        )
      ).code
    ).toBe('conversion_experience_invalid');
    expect(
      (
        await err(() =>
          harness.service.create(
            ACTOR,
            createCommand({
              targetKind: 'skill',
              experience: { matterId: 'matter-9', expectedDigest: snapshot.digest }
            })
          )
        )
      ).code
    ).toBe('conversion_idempotency_key_invalid');
    expect(
      (
        await err(() =>
          harness.service.create(
            ACTOR,
            createCommand({
              targetKind: 'skill',
              idempotencyKey: 'exp-1',
              experience: { matterId: 'matter-9', expectedDigest: `sha256:${'0'.repeat(64)}` }
            })
          )
        )
      ).code
    ).toBe('conversion_experience_changed');
  });

  it('creates an experience job with the snapshot and pinned prompt', async () => {
    const snapshot = fixtureSnapshot();
    const harness = experienceHarness(() => snapshot);
    const job = await harness.service.create(
      ACTOR,
      createCommand({
        targetKind: 'skill',
        prompt: '把验收过的事项沉淀为技能',
        idempotencyKey: 'exp-2',
        experience: { matterId: 'matter-9', expectedDigest: snapshot.digest }
      })
    );
    expect(job.status).toBe('waiting_product');
    expect(job.experience?.id).toBe(snapshot.id);
    expect(harness.started[0]!.message).toContain(`sourceRef 必须为 ${snapshot.id}`);
    const replay = await harness.service.create(
      ACTOR,
      createCommand({
        targetKind: 'skill',
        prompt: '把验收过的事项沉淀为技能',
        idempotencyKey: 'exp-2',
        experience: { matterId: 'matter-9', expectedDigest: snapshot.digest }
      })
    );
    expect(replay.id).toBe(job.id);
  });

  it('hides list entries whose matter is no longer readable', async () => {
    const snapshot = fixtureSnapshot();
    let visible = true;
    const harness = makeHarness({
      experience: {
        resolve: async () => {
          if (!visible) {
            throw new ConversionError('not_found', 'conversion_experience_invalid', '事项不存在。');
          }
          return snapshot;
        }
      }
    });
    await harness.service.create(
      ACTOR,
      createCommand({
        targetKind: 'skill',
        idempotencyKey: 'exp-3',
        experience: { matterId: 'matter-9', expectedDigest: snapshot.digest }
      })
    );
    expect(await harness.service.listJobs(ACTOR, 50)).toHaveLength(1);
    visible = false;
    expect(await harness.service.listJobs(ACTOR, 50)).toHaveLength(0);
  });
});

describe('recovery sweep and shutdown', () => {
  it('re-drives a crashed queued job through the idempotent start', async () => {
    const harness = makeHarness();
    // Simulate a crash between insert and start: a queued row with the agent
    // binding persisted but no collaboration started.
    const now = FIXED_NOW;
    await harness.store.insertJob({
      ...(await seedJob(harness, now)),
      status: 'queued'
    });
    await harness.service.sweepOnce();
    expect(harness.started).toHaveLength(1);
    expect(harness.started[0]!.requestKey).toBe('conversion-run:job-fixed-id');
    expect((await harness.store.getJob('tenant-1', 'job-fixed-id')).status).toBe('waiting_product');
  });

  it('claims active jobs under a lease and releases it afterwards', async () => {
    const harness = makeHarness({
      receipts: { observe: async () => ({ taskId: '', queueId: '', runId: '', traceId: '' }) }
    });
    await harness.service.create(ACTOR, createCommand());
    const claimed = await harness.store.claimActiveJobs(
      'other-instance',
      FIXED_NOW,
      new Date(FIXED_NOW.getTime() + 30_000),
      8
    );
    expect(claimed).toHaveLength(1);
    // A concurrent sweeper cannot claim the leased row.
    expect(
      await harness.store.claimActiveJobs(
        'test-instance',
        FIXED_NOW,
        new Date(FIXED_NOW.getTime() + 30_000),
        8
      )
    ).toHaveLength(0);
    await harness.store.releaseLease('tenant-1', 'job-fixed-id', 'wrong-owner');
    expect(
      await harness.store.claimActiveJobs(
        'test-instance',
        FIXED_NOW,
        new Date(FIXED_NOW.getTime() + 30_000),
        8
      )
    ).toHaveLength(0);
    await harness.store.releaseLease('tenant-1', 'job-fixed-id', 'other-instance');
    expect(
      await harness.store.claimActiveJobs(
        'test-instance',
        FIXED_NOW,
        new Date(FIXED_NOW.getTime() + 30_000),
        8
      )
    ).toHaveLength(1);
  });

  it('drain waits for in-flight calls and post-close calls reject', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = makeHarness({
      canceller: {
        cancel: async () => {
          await gate;
        }
      }
    });
    const job = await harness.service.create(ACTOR, createCommand());
    const pending = harness.service.cancel(ACTOR, job.id);
    const drain = (async () => {
      harness.service.close();
      await harness.service.drain();
    })();
    let drained = false;
    void drain.then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    release();
    await pending;
    await drain;
    expect(drained).toBe(true);
    await expect(harness.service.create(ACTOR, createCommand())).rejects.toMatchObject({
      code: 'conversion_unavailable'
    });
    await expect(harness.service.sweepOnce()).resolves.toBe(0);
  });

  it('the Cordis plugin owns lifecycle: apply starts the sweep, dispose closes and drains', async () => {
    const harness = makeHarness();
    const context = new Context();
    const fiber = context.plugin(
      createConversionPlugin({
        store: harness.store,
        transactor: new MemoryConversionTransactor(),
        audit: harness.audit,
        sources: null,
        experience: null,
        native: null,
        constructionAgents: null,
        collaboration: null,
        canceller: null,
        receipts: null,
        products: null,
        now: () => FIXED_NOW
      }),
      {
        sweepIntervalMs: 100,
        leaseTtlMs: 1000,
        sweepBatch: 4,
        observationTimeoutMs: 60_000
      }
    );
    await fiber;
    const host = context.conversion;
    expect(host.closed).toBe(false);
    await fiber.dispose();
    expect(host.closed).toBe(true);
    await expect(host.conversion.listJobs(ACTOR, 50)).rejects.toMatchObject({
      code: 'conversion_unavailable'
    });
  });
});

async function seedJob(harness: Harness, now: Date): Promise<ConversionJob> {
  void harness;
  return {
    tenantId: 'tenant-1',
    id: 'job-fixed-id',
    ownerUserId: 'user-1',
    targetKind: 'agent',
    prompt: '把费用报销流程做成一个智能体',
    experience: null,
    status: 'queued',
    sandboxId: '',
    serviceName: '',
    taskId: '',
    runId: '',
    agentId: 'agent-constructor',
    collaborationId: '',
    grantId: 'grant-1',
    route: 'platform_native',
    reasonCode: 'simple_structured_prompt',
    policyRevisionId: 'conversion-route.tlaic.io/v1',
    policyDigest: 'sha256:conversion-route-v1',
    agentSlotBindingRef: 'grant-1|agent-constructor||platform_native',
    authoringPluginKey: 'agent_authoring',
    externalExecution: { taskId: '', queueId: '', runId: '', traceId: '' },
    resultText: '',
    productId: '',
    productName: '',
    productRevision: '',
    writeReceipt: {
      tenantId: 'tenant-1',
      operationId: '',
      idempotencyKey: '',
      definitionDigest: '',
      occurredAt: null
    },
    lastError: '',
    idempotencyKey: '',
    createdAt: now,
    updatedAt: now,
    events: [],
    leaseOwner: '',
    leaseUntil: null
  };
}

describe('skill candidate distillation and replay', () => {
  const sample = (runId: string, over: Record<string, unknown> = {}) => ({
    tenantId: 'tenant-1',
    runId,
    patternTitle: '周报汇总',
    appliesWhen: ['周报场景'],
    dependsOn: ['builtin:docs@1.2.0'],
    inputShape: ['text: 需求描述'],
    outputShape: ['text: 结构化周报'],
    input: `输入-${runId}`,
    outcome: `产出-${runId}`,
    latencyMs: 100,
    costMicros: 500,
    occurredAt: FIXED_NOW,
    ...over
  });

  it('refuses to invent a pattern from insufficient evidence', () => {
    try {
      extractSkillCandidate('tenant-1', 'user-1', 'm-1', [sample('r1')], FIXED_NOW);
      expect.unreachable();
    } catch (error) {
      expect((error as { candidate: SkillCandidate }).candidate.status).toBe(
        'evidence_insufficient'
      );
    }
    expect(() =>
      extractSkillCandidate(
        'tenant-1',
        'user-1',
        'm-1',
        [sample('r1'), sample('r2', { tenantId: 'tenant-2' })],
        FIXED_NOW
      )
    ).toThrow('cross-tenant');
    expect(() =>
      extractSkillCandidate(
        'tenant-1',
        'user-1',
        'm-1',
        [sample('r1', { appliesWhen: [] }), sample('r2', { appliesWhen: [] })],
        FIXED_NOW
      )
    ).toThrow('no shared applicability condition');
  });

  it('distills a constrained candidate from consistent samples', () => {
    const candidate = extractSkillCandidate(
      'tenant-1',
      'user-1',
      'm-1',
      [sample('r1'), sample('r2', { latencyMs: 400 })],
      FIXED_NOW
    );
    expect(candidate.status).toBe('draft');
    expect(candidate.sampleRefs).toEqual(['r1', 'r2']);
    expect(candidate.budget).toEqual({ maxLatencyMs: 400, maxCostMicros: 500 });
    expect(candidate.cases).toHaveLength(2);
    expect(candidate.exitConditions).toEqual(['样本前提变化时停止并回到人工处理']);
  });

  it('degrades on failed cases or budget regression and adopts only on full pass', () => {
    const candidate = extractSkillCandidate(
      'tenant-1',
      'user-1',
      'm-1',
      [sample('r1'), sample('r2')],
      FIXED_NOW
    );
    const pass = candidate.cases.map((c) => ({
      caseId: c.caseId,
      passed: true,
      diff: '',
      latencyMs: 100,
      costMicros: 500,
      error: ''
    }));
    expect(evaluateReplay(candidate, pass, 1, 0.5).status).toBe('adoptable');
    expect(evaluateReplay(candidate, pass.slice(1), 1, 0.5).status).toBe('replay_degraded');
    expect(
      evaluateReplay(candidate, [{ ...pass[0]!, passed: false }, pass[1]!], 1, 0.5).status
    ).toBe('replay_degraded');
    expect(
      evaluateReplay(candidate, [{ ...pass[0]!, latencyMs: 5000 }, pass[1]!], 1, 0.5).status
    ).toBe('replay_degraded');
    expect(evaluateReplay(candidate, pass, 0.2, 0.5).status).toBe('replay_degraded');
  });

  it('replays frozen cases through the caller-provided runner with fencing', async () => {
    const candidate = extractSkillCandidate(
      'tenant-1',
      'user-1',
      'm-1',
      [sample('r1'), sample('r2')],
      FIXED_NOW
    );
    await expect(
      replayCandidate(
        'tenant-1',
        'user-2',
        candidate,
        async () => ({ output: '', latencyMs: 1, costMicros: 1 }),
        () => 1,
        0.5
      )
    ).rejects.toThrow('replay unavailable');
    const { candidate: evaluated, results } = await replayCandidate(
      'tenant-1',
      'user-1',
      candidate,
      async (_c, input) => ({
        output: `产出-${input.replace('输入-', '')}`,
        latencyMs: 90,
        costMicros: 400
      }),
      (recorded, observed) => (recorded === observed ? 1 : 0),
      0.5
    );
    expect(evaluated.status).toBe('adoptable');
    expect(results.every((result) => result.passed)).toBe(true);
    const evidence = describeReplayEvidence(evaluated, results, FIXED_NOW);
    expect(evidence.mechanismImplemented[0]).toContain('冻结样例回放');
    expect(evidence.unverifiedGeneralization).toHaveLength(3);
  });
});

describe('in-memory store tenant isolation', () => {
  it('isolates jobs and events across tenants whose tenantId+id concatenations collide', async () => {
    const ids = ['2-job', '-job'];
    let idx = 0;
    const { service, store } = makeHarness({ newId: () => ids[idx++]! });

    const jobA = await service.create({ tenantId: 'tenant-1', userId: 'user-a' }, createCommand());
    expect(jobA.id).toBe('2-job');

    // Before the fix, `${tenantId}${id}` collides: 'tenant-1' + '2-job' === 'tenant-12' + '-job'.
    await expect(store.getJob('tenant-12', '-job')).rejects.toMatchObject({
      code: 'conversion_job_not_found'
    });

    const jobB = await service.create({ tenantId: 'tenant-12', userId: 'user-b' }, createCommand());
    expect(jobB.id).toBe('-job');
    expect((await store.getJob('tenant-1', '2-job')).ownerUserId).toBe('user-a');
    expect((await store.getJob('tenant-12', '-job')).ownerUserId).toBe('user-b');
  });
});

describe('ConversionStore SQL and in-memory parity', () => {
  const cleanup: (() => Promise<unknown>)[] = [];

  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  function sampleJob(overrides: Partial<ConversionJob> = {}): ConversionJob {
    const createdAt = overrides.createdAt ?? new Date('2026-09-18T10:00:00.000Z');
    return {
      id: 'job-1',
      tenantId: 'tenant-1',
      ownerUserId: 'user-1',
      targetKind: 'skill',
      prompt: '生成技能',
      status: 'running',
      sandboxId: '',
      serviceName: '',
      taskId: '',
      runId: '',
      agentId: 'agent-1',
      collaborationId: '',
      grantId: '',
      route: '',
      reasonCode: '',
      policyRevisionId: '',
      policyDigest: '',
      agentSlotBindingRef: '',
      authoringPluginKey: '',
      externalExecution: { taskId: '', queueId: '', runId: '', traceId: '' },
      resultText: '',
      productId: '',
      productName: '',
      productRevision: '',
      writeReceipt: {
        tenantId: overrides.tenantId ?? 'tenant-1',
        operationId: '',
        idempotencyKey: '',
        definitionDigest: '',
        occurredAt: null
      },
      lastError: '',
      idempotencyKey: '',
      createdAt,
      updatedAt: createdAt,
      experience: null,
      leaseOwner: '',
      leaseUntil: null,
      events: [],
      ...overrides
    };
  }

  async function openSqliteConversionStore(): Promise<SqlConversionStore> {
    const root = await mkdtemp(join(tmpdir(), 'keeco-conversion-sql-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const db = await SqliteDatabase.open(join(root, 'db.sqlite'));
    cleanup.push(() => db.close());
    await db.query(`
      CREATE TABLE capability_conversion_jobs (
        tenant_id TEXT NOT NULL,
        id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        sandbox_id TEXT NOT NULL DEFAULT '',
        service_name TEXT NOT NULL DEFAULT '',
        task_id TEXT NOT NULL DEFAULT '',
        run_id TEXT NOT NULL DEFAULT '',
        agent_id TEXT NOT NULL DEFAULT '',
        collaboration_id TEXT NOT NULL DEFAULT '',
        grant_id TEXT NOT NULL DEFAULT '',
        route TEXT NOT NULL DEFAULT '',
        reason_code TEXT NOT NULL DEFAULT '',
        policy_revision_id TEXT NOT NULL DEFAULT '',
        policy_digest TEXT NOT NULL DEFAULT '',
        agent_slot_binding_ref TEXT NOT NULL DEFAULT '',
        authoring_plugin_key TEXT NOT NULL DEFAULT '',
        external_task_id TEXT NOT NULL DEFAULT '',
        external_queue_id TEXT NOT NULL DEFAULT '',
        external_run_id TEXT NOT NULL DEFAULT '',
        external_trace_id TEXT NOT NULL DEFAULT '',
        result_text TEXT NOT NULL DEFAULT '',
        product_id TEXT NOT NULL DEFAULT '',
        product_name TEXT NOT NULL DEFAULT '',
        product_revision TEXT NOT NULL DEFAULT '',
        write_receipt_operation_id TEXT NOT NULL DEFAULT '',
        write_receipt_idempotency_key TEXT NOT NULL DEFAULT '',
        write_receipt_digest TEXT NOT NULL DEFAULT '',
        write_receipt_occurred_at TEXT,
        last_error TEXT NOT NULL DEFAULT '',
        idempotency_key TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        experience_snapshot TEXT,
        lease_owner TEXT NOT NULL DEFAULT '',
        lease_until TEXT,
        PRIMARY KEY (tenant_id, id)
      )
    `);
    await db.query(`
      CREATE TABLE capability_conversion_events (
        tenant_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        event_kind TEXT NOT NULL,
        run_id TEXT NOT NULL DEFAULT '',
        task_id TEXT NOT NULL DEFAULT '',
        agent_id TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        tool_name TEXT NOT NULL DEFAULT '',
        file_path TEXT NOT NULL DEFAULT '',
        terminal INTEGER NOT NULL DEFAULT 0,
        occurred_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, job_id, seq)
      )
    `);
    return new SqlConversionStore(sqliteEngine(db));
  }

  it('SqlConversionStore.claimActiveJobs loads persisted events scoped per tenant and ordered by createdAt ASC', async () => {
    const store = await openSqliteConversionStore();
    const tLate = new Date('2026-09-18T10:05:00.000Z');
    const tEarly = new Date('2026-09-18T10:01:00.000Z');
    // Two tenants sharing the same job id, inserted out of createdAt order.
    await store.insertJob(sampleJob({ tenantId: 'tenant-b', id: 'shared-id', createdAt: tLate }));
    await store.insertJob(sampleJob({ tenantId: 'tenant-a', id: 'shared-id', createdAt: tEarly }));
    await store.replaceEvents('tenant-a', 'shared-id', [
      {
        seq: 2,
        kind: 'tool_call',
        runId: 'run-a',
        taskId: 'task-a',
        agentId: 'agent-1',
        text: 'second-a',
        toolName: 'write_file',
        filePath: '/a',
        terminal: false,
        occurredAt: tEarly
      },
      {
        seq: 1,
        kind: 'progress',
        runId: 'run-a',
        taskId: 'task-a',
        agentId: 'agent-1',
        text: 'first-a',
        toolName: '',
        filePath: '',
        terminal: false,
        occurredAt: tEarly
      }
    ]);
    await store.replaceEvents('tenant-b', 'shared-id', [
      {
        seq: 1,
        kind: 'progress',
        runId: 'run-b',
        taskId: 'task-b',
        agentId: 'agent-1',
        text: 'only-b',
        toolName: '',
        filePath: '',
        terminal: false,
        occurredAt: tLate
      }
    ]);

    const now = new Date('2026-09-18T10:10:00.000Z');
    const leaseUntil = new Date('2026-09-18T10:15:00.000Z');
    const claimed = await store.claimActiveJobs('worker-1', now, leaseUntil, 10);

    expect(claimed.map((job) => job.tenantId)).toEqual(['tenant-a', 'tenant-b']);
    expect(claimed[0]!.events.map((event) => [event.seq, event.text])).toEqual([
      [1, 'first-a'],
      [2, 'second-a']
    ]);
    expect(claimed[1]!.events.map((event) => [event.seq, event.text])).toEqual([[1, 'only-b']]);
  });

  it('InMemoryConversionStore.releaseLease respects transaction commit and rollback', async () => {
    const store = new InMemoryConversionStore();
    const transactor = new MemoryConversionTransactor();
    const t0 = new Date('2026-09-18T10:00:00.000Z');
    const leaseUntil = new Date('2026-09-18T10:05:00.000Z');
    await store.insertJob(sampleJob({ id: 'job-tx', createdAt: t0 }));
    const [claimed] = await store.claimActiveJobs('worker-1', t0, leaseUntil, 1);
    expect(claimed?.leaseOwner).toBe('worker-1');

    // A rolled-back transaction must NOT release the lease.
    await expect(
      transactor.within(async (tx) => {
        await store.releaseLease('tenant-1', 'job-tx', 'worker-1', tx);
        // Staged release must not be visible before commit.
        const mid = await store.getJob('tenant-1', 'job-tx');
        expect(mid.leaseOwner).toBe('worker-1');
        throw new Error('abort-tx');
      })
    ).rejects.toThrow('abort-tx');

    const afterRollback = await store.getJob('tenant-1', 'job-tx');
    expect(afterRollback.leaseOwner).toBe('worker-1');
    expect(afterRollback.leaseUntil?.toISOString()).toBe(leaseUntil.toISOString());

    // A committed transaction releases the lease.
    await transactor.within(async (tx) => {
      await store.releaseLease('tenant-1', 'job-tx', 'worker-1', tx);
    });
    const afterCommit = await store.getJob('tenant-1', 'job-tx');
    expect(afterCommit.leaseOwner).toBe('');
    expect(afterCommit.leaseUntil).toBeNull();
  });

  it('InMemoryConversionStore.claimActiveJobs claims oldest active jobs first (createdAt ASC)', async () => {
    const store = new InMemoryConversionStore();
    await store.insertJob(
      sampleJob({ id: 'job-newest', createdAt: new Date('2026-09-18T10:03:00.000Z') })
    );
    await store.insertJob(
      sampleJob({ id: 'job-oldest', createdAt: new Date('2026-09-18T10:01:00.000Z') })
    );
    await store.insertJob(
      sampleJob({ id: 'job-middle', createdAt: new Date('2026-09-18T10:02:00.000Z') })
    );

    const now = new Date('2026-09-18T10:10:00.000Z');
    const leaseUntil = new Date('2026-09-18T10:15:00.000Z');
    const claimed = await store.claimActiveJobs('worker-1', now, leaseUntil, 2);
    expect(claimed.map((job) => job.id)).toEqual(['job-oldest', 'job-middle']);
  });
});
