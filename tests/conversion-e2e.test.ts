import { accountAuthority } from './helpers/account-world.js';
import { openIdentityDirectory } from './helpers/identity-directory.js';

import type { SessionPrincipal } from '../apps/api/src/session-auth.js';
import { recordApprovalFixture } from './helpers/approved-agent-fixture.js';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  builtinTestCapabilities,
  type ModelClient
} from '@keeco/agent-runtime';
import {
  CollaborationService,
  InMemoryCollaborationStore
} from './helpers/retired-collaboration/index.js';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  InMemoryAgentPlatformStore,
  type AgentPlatformStore
} from '@keeco/agent-platform';
import { SkillService, InMemorySkillStore } from '@keeco/skills';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { IdentityAuthorizationService } from '@keeco/identity';
import { MatterService } from './helpers/retired-matter/index.js';
import {
  ConversionService,
  InMemoryConversionAuditLog,
  InMemoryConversionStore,
  MemoryConversionTransactor,
  composeConversionPorts,
  conversionSkillKey,
  createAgentPlatformConstructionResolver,
  createCatalogProductWriter,
  createMatterExperienceResolver,
  isValidExperience,
  type ConversionJob,
  type ConversionServiceDeps
} from '@keeco/conversion';
import { InMemoryMatterStore } from './matter-fakes.js';
import {
  createCollaborationCanceller,
  createCollaborationReceiptObserver,
  createCollaborationStarter
} from './helpers/conversion-collaboration-fixture.js';
import { registerConversionRoutes } from '../apps/api/src/conversion.js';

/**
 * P21e round-2 end-to-end tests: the conversion service wired through the
 * REAL adapters to the real in-memory domain implementations — identity
 * sessions + authorization, artifacts, agent-platform (verified install
 * chain + draft catalogs), skills, matter, and the collaboration service on
 * the agent-runtime ledger. Nothing here stubs a domain authority; the model
 * client is the sanctioned test adapter and conversion never completes from
 * it (completion requires the real draft write-back via the real catalogs).
 *
 * US11 slice (c): the collaboration construction adapters left the package
 * (production binds no starter — the aggregate is retired), so this suite
 * binds them from the transitional fixture over the SAME real
 * CollaborationService, keeping the construction lane provable until a
 * unified-Session starter exists.
 */

const TENANT = 'tenant-1';
const NOW = new Date('2026-01-01T00:00:00Z');

const cleanup: FastifyInstance[] = [];
const authCleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const app of cleanup.splice(0).reverse()) await app.close();
  for (const close of authCleanup.splice(0).reverse()) await close();
});

const echoModel: ModelClient = {
  id: 'e2e-model',
  async generate() {
    return { content: 'construction turn done', toolCalls: [] };
  }
};

const CONSTRUCTION_SPEC = {
  apiVersion: 'agent.tlaic.io/v1alpha1',
  kind: 'Agent',
  metadata: { key: 'construction-bot', name: 'Construction Bot' },
  instructions: { system: 'You build drafts.' },
  graph: { nodes: [], controlEdges: [] },
  triggerContract: { triggers: [{ id: 't1', kind: 'conversation' }] }
};

const DECISION = {
  evidenceSetDigest: `sha256:${'e'.repeat(64)}`,
  waiverSetDigest: `sha256:${'0'.repeat(64)}`,
  policyRevision: 'policy/2026-09',
  attestationKeyId: 'key-2026-09',
  attestation: 'ATTESTED-BY-OPERATOR',
  actor: 'approver-1'
};

interface Stack {
  service: ConversionService;
  conversionStore: InMemoryConversionStore;
  audit: InMemoryConversionAuditLog;
  identity: { resolveSession: (token: string) => Promise<SessionPrincipal | null> };
  authorization: IdentityAuthorizationService;
  collaboration: CollaborationService;
  runs: AgentRunService;
  agentPlatform: AgentPlatformStore;
  authoring: AgentAuthoringService;
  skills: SkillService;
  artifacts: ArtifactService;
  matter: MatterService;
  constructionAgentId: string;
  tokens: { user: string; admin: string };
  users: { user: string; admin: string };
}

async function makeStack(over: Partial<ConversionServiceDeps> = {}): Promise<Stack> {
  // Identity: real users + sessions + the role directory for agent.manage.
  const {
    identity: accountDirectory,
    accounts,
    guard
  } = await accountAuthority(authCleanup, TENANT);
  const identity = { resolveSession: guard.resolve };
  const directory = await openIdentityDirectory({ now: () => NOW });
  authCleanup.push(() => directory.close());
  const user = await accountDirectory.createUser({
    email: 'user@example.com',
    displayName: 'User',
    password: 'password-12345',
    roles: ['member']
  });
  const admin = await accountDirectory.createUser({
    email: 'admin@example.com',
    displayName: 'Admin',
    password: 'password-12345',
    roles: ['tenant_admin']
  });
  const userLogin = await accounts.login({
    email: 'user@example.com',
    password: 'password-12345',
    ip: '127.0.0.1',
    userAgent: 'vitest'
  });
  const adminLogin = await accounts.login({
    email: 'admin@example.com',
    password: 'password-12345',
    ip: '127.0.0.1',
    userAgent: 'vitest'
  });
  if (!userLogin || !adminLogin) throw new Error('test logins must succeed');
  await directory.seedUser({ id: user.id, tenantId: TENANT, roles: ['member'] });
  await directory.seedUser({ id: admin.id, tenantId: TENANT, roles: ['tenant_admin'] });
  const authorization = new IdentityAuthorizationService({
    users: directory.users,
    directory: directory.directory,
    transactor: directory.transactor,
    audit: directory.audit,
    now: () => NOW
  });

  // Agent-platform: a real verified install chain for the construction agent.
  const agentPlatform = new InMemoryAgentPlatformStore();
  const authoring = new AgentAuthoringService(agentPlatform, () => NOW);
  const lifecycle = new AgentLifecycleService(agentPlatform, () => NOW);
  const { agent } = await authoring.createAgent({
    tenantId: TENANT,
    name: 'Construction Bot',
    actor: 'author-1',
    spec: CONSTRUCTION_SPEC
  });
  const { candidate } = await lifecycle.createCandidate({
    tenantId: TENANT,
    agentId: agent.id,
    requiredSuites: ['suite-smoke'],
    actor: 'author-1'
  });
  const { revision } = await recordApprovalFixture(agentPlatform, lifecycle, {
    tenantId: TENANT,
    candidateId: candidate.id,
    outcome: 'approved',
    ...DECISION
  });
  if (!revision) throw new Error('approval must mint a revision');
  const { release } = await lifecycle.publishRelease({
    tenantId: TENANT,
    agentId: agent.id,
    revisionId: revision.id,
    channel: 'stable',
    actor: 'author-1'
  });
  await lifecycle.install({
    tenantId: TENANT,
    agentId: agent.id,
    releaseId: release.id,
    actor: 'author-1'
  });

  // Collaboration on the agent-runtime ledger.
  const runStore = new InMemoryRunStore();
  let idSeq = 0;
  const makeId = (prefix: string) => `${prefix}_${(idSeq++).toString(36).padStart(8, '0')}`;
  const runs = new AgentRunService({
    store: runStore,
    targets: [new LocalTrustedTarget(echoModel, builtinTestCapabilities())],
    authority: 'local-test',
    scope: { tenantId: TENANT, workspaceId: 'wsp-1' },
    workerId: 'w1',
    leaseTtlMs: 60_000,
    now: () => NOW,
    makeId
  });
  const collaboration = new CollaborationService({
    store: new InMemoryCollaborationStore(),
    runs,
    runLedger: runStore,
    scope: { tenantId: TENANT, workspaceId: 'wsp-1' },
    now: () => NOW,
    makeId
  });

  // Skills, artifacts, matter — all real memory implementations.
  const skills = new SkillService(new InMemorySkillStore(), () => NOW);
  const artifacts = new ArtifactService(
    new InMemoryArtifactMetaStore(),
    new InMemoryBlobStore(),
    () => NOW
  );
  let matterSeq = 0;
  const matter = new MatterService({
    store: new InMemoryMatterStore(),
    ids: (prefix: string) => `${prefix}-${(++matterSeq).toString().padStart(4, '0')}`,
    now: () => NOW,
    workspaceId: 'wsp-1'
  });

  const conversionStore = new InMemoryConversionStore();
  const audit = new InMemoryConversionAuditLog();
  const deps: ConversionServiceDeps = {
    store: conversionStore,
    transactor: new MemoryConversionTransactor(),
    audit,
    ...composeConversionPorts({
      artifacts,
      matter,
      agentLifecycle: lifecycle,
      constructionAgentId: agent.id,
      agentPlatform,
      skills,
      nativeSkillGenerator: async (job: ConversionJob) =>
        `# ${job.prompt.split('\n')[0] ?? '技能'}\n\n## 适用\n来自转化任务 ${job.id}`
    }),
    // The retired construction lane, bound from the transitional fixture over
    // the real collaboration service (slice (c): no production binding).
    collaboration: createCollaborationStarter(collaboration),
    canceller: createCollaborationCanceller(collaboration),
    receipts: createCollaborationReceiptObserver(collaboration),
    now: () => NOW,
    newId: () => makeId('job'),
    ...over
  };
  const service = new ConversionService(deps);
  return {
    service,
    conversionStore,
    audit,
    identity,
    authorization,
    collaboration,
    runs,
    agentPlatform,
    authoring,
    skills,
    artifacts,
    matter,
    constructionAgentId: agent.id,
    tokens: { user: userLogin.token, admin: adminLogin.token },
    users: { user: user.id, admin: admin.id }
  };
}

interface TestRequest extends FastifyRequest {
  testPrincipal: SessionPrincipal | null;
}

function makeHttp(stack: Stack): FastifyInstance {
  const app = Fastify({ logger: false });
  cleanup.push(app);
  app.decorateRequest('testPrincipal', null);
  app.addHook('onRequest', async (request) => {
    const token = request.headers['x-test-session'];
    (request as TestRequest).testPrincipal =
      typeof token === 'string' && token !== '' ? await stack.identity.resolveSession(token) : null;
  });
  registerConversionRoutes(app, {
    service: stack.service,
    resolveActor: (request) => {
      const principal = (request as TestRequest).testPrincipal;
      return principal ? { tenantId: principal.user.tenantId, userId: principal.user.id } : null;
    },
    authorizeRuntime: async (actor) => {
      const decision = await stack.authorization.authorize({
        subjectId: actor.userId,
        scope: { kind: 'tenant', tenantId: actor.tenantId },
        permission: 'agent.manage'
      });
      return decision.allowed ? 'allow' : 'deny';
    }
  });
  return app;
}

const createBody = {
  targetKind: 'agent',
  prompt: '把费用报销流程做成一个智能体'
};

describe('E2E: agent conversion through the real collaboration and catalog', () => {
  it('create → real collaboration start → real draft write-back → completed with audit chain', async () => {
    const stack = await makeStack();
    const app = makeHttp(stack);
    const created = await app.inject({
      method: 'POST',
      url: '/api/self/v1/conversion-jobs',
      headers: { 'x-test-session': stack.tokens.user },
      payload: createBody
    });
    expect(created.statusCode).toBe(201);
    const job = created.json();
    expect(job.status).toBe('waiting_product');
    expect(job.agentId).toBe(stack.constructionAgentId);
    expect(job.grantId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);

    // The real collaboration now has a purpose-conversion run with an inner id.
    const run = await stack.collaboration.getOuterRun(job.runId);
    expect(run).not.toBeNull();
    expect(run!.status).toBe('running');
    expect(run!.innerRunId).not.toBeNull();
    const collaboration = await stack.collaboration.getCollaboration(job.collaborationId);
    expect(collaboration?.purpose).toBe('conversion');

    // Refresh merges the durable external identity from the real run.
    const observed = await stack.service.getJob(
      { tenantId: TENANT, userId: stack.users.user },
      job.id
    );
    expect(observed.externalExecution.runId).toBe(job.runId);
    expect(observed.externalExecution.taskId).toBe(run!.innerRunId);
    expect(observed.status).toBe('waiting_product');

    // Simulate the construction agent's authoring write-back through the REAL
    // agent catalog: same deterministic idempotency key the brief pins.
    await stack.authoring.createAgent({
      tenantId: TENANT,
      name: '报销智能体',
      actor: stack.constructionAgentId,
      spec: {
        ...CONSTRUCTION_SPEC,
        metadata: { ...CONSTRUCTION_SPEC.metadata, name: '报销智能体' }
      },
      idempotencyKey: `conversion:${job.id}`
    });
    const completed = await stack.service.getJob(
      { tenantId: TENANT, userId: stack.users.user },
      job.id
    );
    expect(completed.status).toBe('completed');
    expect(completed.productId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(completed.productRevision).toBe('draft:1');
    expect(completed.writeReceipt.operationId).toBe(`conversion-write:${job.id}`);
    expect(completed.writeReceipt.idempotencyKey).toBe(`conversion:${job.id}`);
    expect(completed.writeReceipt.definitionDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(stack.audit.entries.map((entry) => entry.action)).toEqual([
      'conversion.job.create',
      'conversion.job.start',
      'conversion.job.complete'
    ]);
  });

  it('cancel converges through the real collaboration command and receipts', async () => {
    const stack = await makeStack();
    const app = makeHttp(stack);
    const created = await app.inject({
      method: 'POST',
      url: '/api/self/v1/conversion-jobs',
      headers: { 'x-test-session': stack.tokens.user },
      payload: createBody
    });
    const job = created.json();
    const cancelled = await app.inject({
      method: 'POST',
      url: '/api/self/v1/conversion-jobs/cancel',
      headers: { 'x-test-session': stack.tokens.user },
      payload: { id: job.id }
    });
    expect(cancelled.json().status).toBe('cancelling');
    // The real outer run: inner was pending, so cancel settles immediately.
    const run = await stack.collaboration.getOuterRun(job.runId);
    expect(run!.status).toBe('cancelled');
    // The job converges only by observing the real cancelled state.
    const converged = await stack.service.getJob(
      { tenantId: TENANT, userId: stack.users.user },
      job.id
    );
    expect(converged.status).toBe('cancelled');
    expect(stack.audit.entries.map((entry) => entry.action)).toEqual([
      'conversion.job.create',
      'conversion.job.start',
      'conversion.job.cancel',
      'conversion.job.cancel'
    ]);
  });

  it('recovers a crashed queued job through the real idempotent start', async () => {
    const stack = await makeStack();
    // Simulate the crash window: the row was inserted (agent binding pinned)
    // but the start never happened.
    await stack.conversionStore.insertJob({
      tenantId: TENANT,
      id: 'job-crashed',
      ownerUserId: stack.users.user,
      targetKind: 'agent',
      prompt: '把费用报销流程做成一个智能体',
      experience: null,
      status: 'queued',
      sandboxId: '',
      serviceName: '',
      taskId: '',
      runId: '',
      agentId: stack.constructionAgentId,
      collaborationId: '',
      grantId: 'ins_pinned',
      route: 'platform_native',
      reasonCode: 'simple_structured_prompt',
      policyRevisionId: 'conversion-route.tlaic.io/v1',
      policyDigest: 'sha256:conversion-route-v1',
      agentSlotBindingRef: 'ins_pinned|agent||platform_native',
      authoringPluginKey: 'agent_authoring',
      externalExecution: { taskId: '', queueId: '', runId: '', traceId: '' },
      resultText: '',
      productId: '',
      productName: '',
      productRevision: '',
      writeReceipt: {
        tenantId: TENANT,
        operationId: '',
        idempotencyKey: '',
        definitionDigest: '',
        occurredAt: null
      },
      lastError: '',
      idempotencyKey: '',
      createdAt: NOW,
      updatedAt: NOW,
      events: [],
      leaseOwner: '',
      leaseUntil: null
    });
    await stack.service.sweepOnce();
    const recovered = await stack.conversionStore.getJob(TENANT, 'job-crashed');
    expect(recovered.status).toBe('waiting_product');
    const run = await stack.collaboration.getOuterRun(recovered.runId);
    expect(run).not.toBeNull();
    expect(run!.requestKey).toBe('conversion-run:job-crashed');
  });

  it('replays an idempotent create and keeps owners apart over real sessions', async () => {
    const stack = await makeStack();
    const app = makeHttp(stack);
    const body = { ...createBody, idempotencyKey: 'replay-key-1' };
    const first = await app.inject({
      method: 'POST',
      url: '/api/self/v1/conversion-jobs',
      headers: { 'x-test-session': stack.tokens.user },
      payload: body
    });
    const replay = await app.inject({
      method: 'POST',
      url: '/api/self/v1/conversion-jobs',
      headers: { 'x-test-session': stack.tokens.user },
      payload: body
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.json().id).toBe(first.json().id);
    // The admin is a different subject: the job is invisible to it (404/[]).
    const foreign = await app.inject({
      url: `/api/self/v1/conversion-jobs/detail?id=${first.json().id}`,
      headers: { 'x-test-session': stack.tokens.admin }
    });
    expect(foreign.statusCode).toBe(404);
    const foreignList = await app.inject({
      url: '/api/self/v1/conversion-jobs',
      headers: { 'x-test-session': stack.tokens.admin }
    });
    expect(foreignList.json().data).toEqual([]);
    // Anonymous callers stay out.
    expect((await app.inject({ url: '/api/self/v1/conversion-jobs' })).statusCode).toBe(401);
  });

  it('gates the runtime scope with the real identity authorization service', async () => {
    const stack = await makeStack();
    const app = makeHttp(stack);
    const member = await app.inject({
      url: '/api/runtime/v1/conversion-jobs',
      headers: { 'x-test-session': stack.tokens.user }
    });
    expect(member.statusCode).toBe(403);
    const admin = await app.inject({
      url: '/api/runtime/v1/conversion-jobs',
      headers: { 'x-test-session': stack.tokens.admin }
    });
    expect(admin.statusCode).toBe(200);
  });
});

describe('E2E: sources, native skill build and experience', () => {
  it('resolves real artifact sources with owner checks and digests', async () => {
    const stack = await makeStack();
    const text = new TextEncoder().encode('# 报销制度\n单笔超过 1000 元需复核。');
    const { record } = await stack.artifacts.put({
      tenantId: TENANT,
      name: 'policy.md',
      mediaType: 'text/markdown',
      content: (async function* () {
        yield text;
      })(),
      createdBy: stack.users.user
    });
    const job = await stack.service.create(
      { tenantId: TENANT, userId: stack.users.user },
      {
        targetKind: 'agent',
        prompt: '建立费用报销治理能力',
        attachmentIds: [record.id],
        sandboxId: '',
        serviceName: '',
        idempotencyKey: '',
        experience: null
      }
    );
    expect(job.status).toBe('waiting_product');
    expect(job.prompt).toContain('来源资料（已由平台校验归属与内容摘要）：');
    expect(job.prompt).toContain(`内容摘要：${record.digest}`);
    expect(job.prompt).toContain('单笔超过 1000 元需复核。');

    // A foreign subject cannot use another user's artifact as a source.
    await expect(
      stack.service.create(
        { tenantId: TENANT, userId: stack.users.admin },
        {
          targetKind: 'agent',
          prompt: '用别人的资料',
          attachmentIds: [record.id],
          sandboxId: '',
          serviceName: '',
          idempotencyKey: '',
          experience: null
        }
      )
    ).rejects.toMatchObject({ code: 'conversion_source_invalid' });
  });

  it('builds a native skill draft through the real skill catalog', async () => {
    const stack = await makeStack();
    const job = await stack.service.create(
      { tenantId: TENANT, userId: stack.users.user },
      {
        targetKind: 'skill',
        prompt: '沉淀报销审批技能',
        attachmentIds: [],
        sandboxId: '',
        serviceName: '',
        idempotencyKey: 'native-skill-1',
        experience: null
      }
    );
    expect(job.status).toBe('waiting_product');
    await stack.service.sweepOnce();
    const completed = await stack.service.getJob(
      { tenantId: TENANT, userId: stack.users.user },
      job.id
    );
    expect(completed.status).toBe('completed');
    const skill = await stack.skills.getSkill(TENANT, { key: conversionSkillKey(job.id) });
    expect(skill.name).toBe('沉淀报销审批技能');
    const draft = await stack.skills.getDraft(TENANT, skill.id, stack.users.user);
    expect(draft).not.toBeNull();
    expect(draft!.sourceRef).toBe(`conversion:${job.id}`);
    expect(draft!.content).toContain('沉淀报销审批技能');
    expect(completed.writeReceipt.idempotencyKey).toBe(conversionSkillKey(job.id));
    expect(completed.writeReceipt.definitionDigest).toBe(draft!.contentDigest);
    // A second author's material must never replace the task owner's binding.
    const writer = createCatalogProductWriter({
      agentPlatform: new InMemoryAgentPlatformStore(),
      skills: stack.skills
    });
    await stack.skills.putDraft({
      ...draft!,
      ownerUserId: stack.users.admin,
      content: '# foreign draft'
    });
    expect((await writer.lookupBound(TENANT, stack.users.user, completed))?.definitionDigest).toBe(
      draft!.contentDigest
    );
    await expect(writer.lookupBound(TENANT, stack.users.admin, completed)).rejects.toMatchObject({
      code: 'conversion_product_unavailable'
    });
    await expect(
      writer.lookupBound('foreign-tenant', stack.users.user, completed)
    ).rejects.toMatchObject({ code: 'conversion_product_unavailable' });
    await stack.skills.discardDraft(TENANT, skill.id, stack.users.user);
    expect(await writer.lookupBound(TENANT, stack.users.user, completed)).toBeNull();
  });

  it('resolves a real matter experience snapshot and completes an experience job', async () => {
    const stack = await makeStack();
    const actor = { tenantId: TENANT, userId: stack.users.user };
    const created = await stack.matter.create(actor, {
      kind: 'general',
      title: '季度报销复盘',
      description: '复盘材料',
      businessObjectRefs: [],
      policyRefs: [],
      closurePolicyRef: 'closure:manual-review',
      state: 'active'
    });
    await stack.matter.updateMemory(actor, {
      matterId: created.id,
      text: '记住：先审批后付款',
      expectedRevision: 0
    });
    await stack.matter.complete(actor, {
      matterId: created.id,
      expectedRowVersion: created.rowVersion,
      summary: '验收通过',
      evidenceRefs: ['run-1']
    });

    const resolver = createMatterExperienceResolver(stack.matter);
    const snapshot = await resolver.resolve(TENANT, stack.users.user, created.id);
    expect(snapshot.matterId).toBe(created.id);
    expect(snapshot.title).toBe('季度报销复盘');
    expect(snapshot.memory).toBe('记住：先审批后付款');
    expect(snapshot.acceptance.summary).toBe('验收通过');
    expect(snapshot.acceptance.evidenceRefs).toEqual(['run-1']);
    expect(snapshot.goals).toEqual([]);
    expect(isValidExperience(snapshot)).toBe(true);

    // A matter without acceptance is refused, not fabricated.
    const unaccepted = await stack.matter.create(actor, {
      kind: 'general',
      title: '未验收事项',
      description: '',
      businessObjectRefs: [],
      policyRefs: [],
      closurePolicyRef: 'closure:manual-review',
      state: 'active'
    });
    await expect(resolver.resolve(TENANT, stack.users.user, unaccepted.id)).rejects.toMatchObject({
      code: 'conversion_experience_not_accepted'
    });
    // A foreign subject sees not-found (so list visibility hides the job).
    await expect(resolver.resolve(TENANT, stack.users.admin, created.id)).rejects.toMatchObject({
      kind: 'not_found'
    });

    // End-to-end: create an experience-backed skill job (collaboration path)
    // and complete it through the real skill catalog write-back.
    const app = makeHttp(stack);
    const createdJob = await app.inject({
      method: 'POST',
      url: '/api/self/v1/conversion-jobs',
      headers: { 'x-test-session': stack.tokens.user },
      payload: {
        targetKind: 'skill',
        prompt: '把验收过的复盘沉淀为技能',
        idempotencyKey: 'exp-e2e-1',
        experience: { matterId: created.id, expectedDigest: snapshot.digest }
      }
    });
    expect(createdJob.statusCode).toBe(201);
    const job = createdJob.json();
    expect(job.experience.id).toBe(snapshot.id);
    expect(job.status).toBe('waiting_product');
    // Simulate the construction agent's skills-admin write-back.
    const skill = await stack.skills.createSkill({
      tenantId: TENANT,
      key: conversionSkillKey(job.id),
      name: '复盘技能',
      actor: stack.constructionAgentId
    });
    await stack.skills.putDraft({
      tenantId: TENANT,
      skillId: skill.id,
      ownerUserId: stack.users.user,
      sourceRef: snapshot.id,
      sourceDigest: snapshot.digest,
      content: '# 复盘技能\n\n先审批后付款。'
    });
    const completed = await stack.service.getJob(actor, job.id);
    expect(completed.status).toBe('completed');
    expect(completed.productId).toBe(skill.id);
    expect(completed.writeReceipt.idempotencyKey).toBe(conversionSkillKey(job.id));
  });
});

describe('adapter honesty boundaries', () => {
  it('refuses plugin products (no draft authority exists) instead of faking completion', async () => {
    const writer = createCatalogProductWriter({
      agentPlatform: new InMemoryAgentPlatformStore(),
      skills: null
    });
    await expect(
      writer.lookupBound(TENANT, 'user-1', {
        id: 'job-p',
        targetKind: 'plugin'
      } as Parameters<typeof writer.lookupBound>[2])
    ).rejects.toMatchObject({
      code: 'conversion_product_unavailable',
      kind: 'unavailable'
    });
  });

  it('refuses construction resolution without a verified installation', async () => {
    const store = new InMemoryAgentPlatformStore();
    const lifecycle = new AgentLifecycleService(store, () => NOW);
    const authoring = new AgentAuthoringService(store, () => NOW);
    const { agent } = await authoring.createAgent({
      tenantId: TENANT,
      name: 'Never Installed',
      actor: 'author-1',
      spec: CONSTRUCTION_SPEC
    });
    const resolver = createAgentPlatformConstructionResolver(lifecycle, {
      constructionAgentId: agent.id
    });
    await expect(
      resolver.resolve(TENANT, 'user-1', 'agent', {
        route: 'platform_native',
        reasonCode: 'simple_structured_prompt',
        policyRevisionId: 'conversion-route.tlaic.io/v1',
        policyDigest: 'sha256:conversion-route-v1',
        agentSlotBindingRef: ''
      })
    ).rejects.toMatchObject({ code: 'workspace_session_unbound' });
    const empty = createAgentPlatformConstructionResolver(lifecycle, { constructionAgentId: '' });
    await expect(
      empty.resolve(TENANT, 'user-1', 'agent', {
        route: 'platform_native',
        reasonCode: 'simple_structured_prompt',
        policyRevisionId: 'conversion-route.tlaic.io/v1',
        policyDigest: 'sha256:conversion-route-v1',
        agentSlotBindingRef: ''
      })
    ).rejects.toMatchObject({ code: 'workspace_session_unbound' });
  });

  it('converges job cancellation when the real construction run is cancelled', async () => {
    const stack = await makeStack();
    const job = await stack.service.create(
      { tenantId: TENANT, userId: stack.users.user },
      {
        targetKind: 'agent',
        prompt: '做一个智能体',
        attachmentIds: [],
        sandboxId: '',
        serviceName: '',
        idempotencyKey: '',
        experience: null
      }
    );
    const run = await stack.collaboration.getOuterRun(job.runId);
    expect(run).not.toBeNull();
    // Cancel the construction run outside the conversion canceller (e.g. an
    // operator action on the collaboration); the job must still converge.
    const command = await stack.collaboration.command(run!.id, 'cancel');
    expect(command.outcome).toBe('accepted');
    const after = await stack.collaboration.getOuterRun(run!.id);
    expect(after!.status).toBe('cancelled');
    const converged = await stack.service.getJob(
      { tenantId: TENANT, userId: stack.users.user },
      job.id
    );
    expect(converged.status).toBe('cancelled');
  });
});
