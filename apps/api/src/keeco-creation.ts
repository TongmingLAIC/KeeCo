import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SqliteDatabase } from '@keeco/storage';
import {
  keecoCreationEdits,
  type KeeCoCreationAttempt,
  type KeeCoCreationCandidate,
  type KeeCoCreationFile,
  type KeeCoCreationKind,
  type KeeCoCreationMemberTarget,
  type KeeCoCreationRelease,
  type KeeCoCreationSource
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { z } from 'zod';
import {
  applyCreationEdits,
  CreationOutputError,
  generateValidatedCreation
} from './keeco-creation-generation.js';
import {
  advanceCreationVersion,
  creationFileChanges,
  creationFiles,
  creationKind,
  creationReviewDigest,
  inspectCreationCandidate
} from './keeco-creation-candidate.js';
import {
  requireCreationMemberTarget,
  validateCreationMemberChange
} from './keeco-creation-members.js';

export type CreationActor = { tenantId: string; userId: string; ownerId: string };
type Actor = CreationActor;
type Candidate = ReturnType<typeof inspectCreationCandidate>;
type Destination = Pick<KeeCoCreationRelease, 'resourceId' | 'revisionId'>;
type MemberChange = { fromId: string; target: KeeCoCreationMemberTarget; memberKey: string };
type Draft = {
  id: string;
  brief?: string;
  previousId?: string | undefined;
  kind: KeeCoCreationKind;
  files: KeeCoCreationFile[];
  baseId: string | null;
  baseFingerprint: string | null;
  digest: string;
  release: KeeCoCreationRelease | null;
  sessionId: string | null;
  memberChange?: MemberChange;
  generation?: KeeCoCreationCandidate['generation'];
};

export interface CreationPublisher {
  sources(actor: Actor, kind: KeeCoCreationKind): Promise<KeeCoCreationSource[]>;
  source(actor: Actor, source: KeeCoCreationSource): Promise<KeeCoCreationFile[]>;
  fingerprint(actor: Actor, kind: KeeCoCreationKind, destination: Destination): Promise<string>;
  validate(candidate: Candidate): void;
  publish(input: {
    actor: Actor;
    candidate: Candidate;
    id: string;
    baseline: Destination | null;
    fingerprint: string | null;
  }): Promise<Destination>;
}

const uuid = z.uuid();
const resourceKey = z.string().min(1).max(520);
const memberTarget = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('create'), parentKey: resourceKey, kind: creationKind }),
  z.strictObject({ mode: z.literal('optimize'), memberKey: resourceKey })
]);
const memberChangeSchema = z.strictObject({
  fromId: uuid,
  target: memberTarget,
  memberKey: resourceKey
});
const generation = z
  .strictObject({
    kind: creationKind,
    baseId: uuid.nullable().optional(),
    brief: z.string().trim().min(1).max(8000),
    previousId: uuid.optional(),
    edits: keecoCreationEdits.optional(),
    memberTarget: memberTarget.optional(),
    requestKey: z.string().min(1).max(200).optional()
  })
  .refine(
    ({ edits, previousId, baseId, memberTarget }) =>
      !edits || (!memberTarget && !!previousId !== !!baseId),
    { message: '精确替换需要指定当前候选或已发布基线中的一个，并按文件路径修改。' }
  );
const approval = z.strictObject({ digest: z.string().regex(/^sha256:[0-9a-f]{64}$/u) });

class CreationProblem extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

/** The host owns every preview and decision. Model calls only return proposed text files. */
export async function registerKeeCoCreationRoutes(options: {
  app: FastifyInstance;
  db: SqliteDatabase;
  actor(request: FastifyRequest): Promise<Actor | null>;
  available?(): boolean | Promise<boolean>;
  ownsSession(actor: Actor, sessionId: string): Promise<boolean>;
  publisher: CreationPublisher;
  generate(input: {
    actor: Actor;
    sessionId: string;
    kind: KeeCoCreationKind;
    targetKind: KeeCoCreationKind;
    mode: 'create' | 'optimize';
    brief: string;
    files: KeeCoCreationFile[];
    requestId: string;
    diagnostic?: string;
    memberTarget?: KeeCoCreationMemberTarget;
    signal?: AbortSignal;
    onUsage(receipt: { modelId: string; promptTokens?: number; completionTokens?: number }): void;
  }): Promise<KeeCoCreationFile[]>;
}) {
  const { app, db, publisher } = options;
  const schema = Number(
    (await db.query("SELECT version FROM keeco_schema_versions WHERE domain='keeco-creation'"))
      .rows[0]?.version ?? 0
  );
  if (schema < 2)
    await db.migrate('keeco-creation', 1, [
      {
        sql: `CREATE TABLE keeco_creation_candidates (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL,
    kind TEXT NOT NULL, files TEXT NOT NULL, base_id TEXT, base_fingerprint TEXT,
    digest TEXT NOT NULL, title TEXT NOT NULL, version TEXT NOT NULL, release TEXT
  )`
      },
      {
        sql: `CREATE INDEX keeco_creation_owner ON keeco_creation_candidates (tenant_id, owner_user_id, id)`
      }
    ]);
  if (schema < 3)
    await db.migrate('keeco-creation', 2, [
      { sql: 'ALTER TABLE keeco_creation_candidates ADD COLUMN session_id TEXT' },
      {
        sql: 'CREATE INDEX keeco_creation_session ON keeco_creation_candidates (tenant_id, owner_user_id, session_id, id)'
      }
    ]);
  if (schema < 4)
    await db.migrate('keeco-creation', 3, [
      { sql: 'ALTER TABLE keeco_creation_candidates ADD COLUMN member_change TEXT' }
    ]);
  if (schema < 5)
    await db.migrate('keeco-creation', 4, [
      { sql: 'ALTER TABLE keeco_creation_candidates ADD COLUMN brief TEXT' }
    ]);

  if (schema < 6)
    await db.migrate('keeco-creation', 5, [
      { sql: 'ALTER TABLE keeco_creation_candidates ADD COLUMN generation TEXT' },
      {
        sql: `CREATE TABLE keeco_creation_requests (
      tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, session_id TEXT NOT NULL,
      request_key TEXT NOT NULL, input_digest TEXT NOT NULL, candidate_id TEXT, error TEXT,
      PRIMARY KEY (tenant_id, owner_user_id, session_id, request_key)
    )`
      }
    ]);

  await db.migrate('keeco-creation', 6, [
    { sql: 'ALTER TABLE keeco_creation_candidates ADD COLUMN previous_id TEXT' }
  ]);

  const scope = (actor: Actor) => [actor.tenantId, actor.userId];
  async function draft(actor: Actor, id: string): Promise<Draft> {
    const row = (
      await db.query(
        'SELECT * FROM keeco_creation_candidates WHERE tenant_id=? AND owner_user_id=? AND id=?',
        [...scope(actor), id]
      )
    ).rows[0];
    if (!row) throw new CreationProblem(404, '找不到此候选版本。');
    return {
      id,
      ...(row.previous_id ? { previousId: String(row.previous_id) } : {}),
      ...(row.generation ? { generation: JSON.parse(String(row.generation)) } : {}),
      ...(typeof row.brief === 'string' ? { brief: row.brief } : {}),
      kind: creationKind.parse(row.kind),
      files: creationFiles.parse(JSON.parse(String(row.files))),
      baseId: row.base_id === null ? null : String(row.base_id),
      baseFingerprint: row.base_fingerprint === null ? null : String(row.base_fingerprint),
      digest: String(row.digest),
      release: row.release ? JSON.parse(String(row.release)) : null,
      sessionId: row.session_id === null ? null : String(row.session_id),
      ...(row.member_change
        ? { memberChange: memberChangeSchema.parse(JSON.parse(String(row.member_change))) }
        : {})
    };
  }

  async function baseline(actor: Actor, kind: KeeCoCreationKind, id: string | null) {
    if (!id) return null;
    const base = await draft(actor, id);
    if (base.kind !== kind || !base.release)
      throw new CreationProblem(409, '请选择同类的已发布版本。');
    return { ...base, release: base.release };
  }

  async function view(
    actor: Actor,
    current: Draft,
    candidate: Candidate,
    base: Draft | null
  ): Promise<KeeCoCreationCandidate> {
    const reviewFiles = (prepared: Candidate) => {
      if (prepared.kind !== 'Plugin') return prepared.files;
      const outputs = new Map(prepared.files.map(({ path, text }) => [path, text]));
      for (const { path, content } of prepared.supply.files)
        outputs.set(path, Buffer.from(content).toString('utf8'));
      return [...outputs].map(([path, text]) => ({ path, text }));
    };
    const outputs = reviewFiles(candidate);
    const previous = current.previousId ? await draft(actor, current.previousId) : null;
    const change = current.memberChange;
    const origin = change && (await draft(actor, change.fromId));
    return {
      id: current.id,
      ...(current.brief ? { brief: current.brief } : {}),
      createdAt: new Date(
        Number.parseInt(current.id.replaceAll('-', '').slice(0, 12), 16)
      ).toISOString(),
      digest: current.digest,
      kind: current.kind,
      baseId: current.baseId,
      title: candidate.title,
      version: candidate.version,
      files: candidate.files,
      ...(previous
        ? {
            previousId: previous.id,
            revisionChanges: creationFileChanges(
              reviewFiles(inspectCreationCandidate(previous.kind, previous.files)),
              outputs
            )
          }
        : {}),
      changes: creationFileChanges(
        base ? reviewFiles(inspectCreationCandidate(base.kind, base.files)) : [],
        outputs
      ),
      ...(change && origin
        ? {
            memberChange: {
              mode: change.target.mode,
              memberKey: change.memberKey,
              changes: creationFileChanges(
                reviewFiles(inspectCreationCandidate(origin.kind, origin.files)),
                outputs
              )
            }
          }
        : {}),
      members: candidate.members,
      operations: candidate.operations,
      dependencies: candidate.dependencies,
      permissions: candidate.permissions,
      release: current.release,
      ...(current.generation ? { generation: current.generation } : {})
    };
  }

  const route =
    (work: (actor: Actor, request: FastifyRequest) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: import('fastify').FastifyReply) => {
      const actor = await options.actor(request);
      if (!actor) return reply.code(401).send({ error: { code: 'authentication_required' } });
      if ((await options.available?.()) === false)
        return reply
          .code(503)
          .send({ error: { code: 'creation_unavailable', message: '创作插件当前不可用。' } });
      try {
        return await work(actor, request);
      } catch (error) {
        if (error instanceof CreationProblem || error instanceof z.ZodError)
          return reply
            .code(error instanceof CreationProblem ? error.status : 400)
            .send({ error: { code: 'creation_invalid', message: error.message } });
        request.log.warn({ err: error }, 'KeeCo Creation request failed');
        return reply.code(409).send({
          error: {
            code: 'creation_failed',
            message: error instanceof Error ? error.message.slice(0, 1200) : '创作操作未完成。'
          }
        });
      }
    };

  const prefix = '/api/v1/keeco-creation';
  // Plugin-owned presence discovery. Ordinary sessions never need a candidate read.
  app.get(
    `${prefix}/sessions`,
    route(async (actor) => ({
      sessionIds: (
        await db.query(
          `SELECT DISTINCT session_id FROM keeco_creation_candidates
      WHERE tenant_id=? AND owner_user_id=? AND session_id IS NOT NULL`,
          scope(actor)
        )
      ).rows.map((row) => String(row.session_id))
    }))
  );
  app.get(
    `${prefix}/sources`,
    route(async (actor, request) => ({
      sources: await publisher.sources(
        actor,
        z.object({ kind: creationKind }).parse(request.query).kind
      )
    }))
  );
  async function importSource(actor: Actor, value: unknown) {
    const input = z
      .strictObject({
        kind: creationKind,
        resourceId: z.string().min(1).max(256),
        revisionId: uuid
      })
      .parse(value);
    return db.coordinate(
      `keeco-creation-import:${JSON.stringify([...scope(actor), input])}`,
      async () => {
        const before = await publisher.fingerprint(actor, input.kind, input);
        const existing = (
          await db.query(
            `SELECT id FROM keeco_creation_candidates
      WHERE tenant_id=? AND owner_user_id=? AND kind=? AND session_id IS NULL
      AND json_extract(release, '$.resourceId')=? AND json_extract(release, '$.revisionId')=?
      ORDER BY id DESC LIMIT 1`,
            [...scope(actor), input.kind, input.resourceId, input.revisionId]
          )
        ).rows[0];
        if (existing) return candidateById(actor, String(existing.id));
        const candidate = inspectCreationCandidate(
          input.kind,
          await publisher.source(actor, { ...input, title: '' })
        );
        if ((await publisher.fingerprint(actor, input.kind, input)) !== before)
          throw new CreationProblem(409, '选定版本已变化，请重新选择。');
        const id = newEntityId();
        const release = { ...input, id, title: candidate.title, version: candidate.version };
        const digest = creationReviewDigest(candidate, null, null, null);
        await db.query(
          `INSERT INTO keeco_creation_candidates
      (id, tenant_id, owner_user_id, kind, files, digest, title, version, release)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            ...scope(actor),
            input.kind,
            JSON.stringify(candidate.files),
            digest,
            candidate.title,
            candidate.version,
            JSON.stringify(release)
          ]
        );
        return view(
          actor,
          {
            id,
            kind: input.kind,
            files: candidate.files,
            baseId: null,
            baseFingerprint: null,
            digest,
            release,
            sessionId: null
          },
          candidate,
          null
        );
      }
    );
  }
  app.post(
    `${prefix}/baselines`,
    route((actor, request) => importSource(actor, request.body))
  );

  app.get(
    `${prefix}/baselines/:id`,
    route(async (actor, request) => {
      const { id } = z.object({ id: uuid }).parse(request.params);
      const published = await draft(actor, id);
      if (!published.release) throw new CreationProblem(409, '请选择已发布的基线版本。');
      return view(
        actor,
        published,
        inspectCreationCandidate(published.kind, published.files),
        null
      );
    })
  );
  app.get(
    `${prefix}/releases`,
    route(async (actor) => ({
      releases: (
        await db.query(
          `SELECT release FROM keeco_creation_candidates AS current
     WHERE tenant_id=? AND owner_user_id=? AND release IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM keeco_creation_candidates AS next
         WHERE next.tenant_id=current.tenant_id AND next.owner_user_id=current.owner_user_id
           AND next.base_id=current.id AND next.release IS NOT NULL)
     ORDER BY id DESC LIMIT 100`,
          scope(actor)
        )
      ).rows.map((row) => JSON.parse(String(row.release)))
    }))
  );

  async function requireSession(actor: Actor, value: string) {
    const sessionId = uuid.parse(value);
    if (!(await options.ownsSession(actor, sessionId)))
      throw new CreationProblem(404, '找不到可用于创作的会话。');
    return sessionId;
  }

  const sessionPath = `${prefix}/sessions/:sessionId`;
  const sessionHead = async (actor: Actor, sessionId: string) =>
    (
      await db.query(
        `SELECT id FROM keeco_creation_candidates
     WHERE tenant_id=? AND owner_user_id=? AND session_id=? ORDER BY id DESC LIMIT 1`,
        [...scope(actor), sessionId]
      )
    ).rows[0]?.id;
  async function currentCandidate(actor: Actor, sessionId: string) {
    await requireSession(actor, sessionId);
    const head = await sessionHead(actor, sessionId);
    if (!head) return null;
    return candidateById(actor, String(head));
  }
  async function candidateById(actor: Actor, id: string) {
    const current = await draft(actor, id);
    return view(
      actor,
      current,
      inspectCreationCandidate(current.kind, current.files),
      await baseline(actor, current.kind, current.baseId)
    );
  }
  app.get(
    `${sessionPath}/candidate`,
    route(async (actor, request) => {
      const sessionId = z.object({ sessionId: uuid }).parse(request.params).sessionId;
      await requireSession(actor, sessionId);
      const { known } = z.object({ known: z.string().max(200).optional() }).parse(request.query);
      const latest = (
        await db.query(
          `SELECT id, digest, release FROM keeco_creation_candidates
        WHERE tenant_id=? AND owner_user_id=? AND session_id=? ORDER BY id DESC LIMIT 1`,
          [...scope(actor), sessionId]
        )
      ).rows[0];
      const token = latest ? `${latest.id}:${latest.digest}:${!!latest.release}` : 'empty';
      if (known === token) return { unchanged: true };
      return { candidate: latest ? await candidateById(actor, String(latest.id)) : null, token };
    })
  );

  async function generateCandidate(
    actor: Actor,
    sessionId: string,
    value: unknown,
    signal?: AbortSignal
  ) {
    const deadline = AbortSignal.timeout(540_000);
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    await requireSession(actor, sessionId);
    signal?.throwIfAborted();
    const input = generation.parse(value);
    const work = async () => {
      const head = await sessionHead(actor, sessionId);
      const previous = input.previousId ? await draft(actor, input.previousId) : null;
      const baseId = input.baseId === undefined ? (previous?.baseId ?? null) : input.baseId;
      if (
        previous &&
        (head !== previous.id ||
          previous.sessionId !== sessionId ||
          previous.kind !== input.kind ||
          previous.baseId !== baseId ||
          previous.release)
      )
        throw new CreationProblem(409, '请从当前会话的待审阅候选继续。');
      const base = await baseline(actor, input.kind, baseId);
      const baseFingerprint = base
        ? await publisher.fingerprint(actor, base.kind, base.release)
        : null;
      const basePackage = base && inspectCreationCandidate(base.kind, base.files);
      const origin = previous ?? base;
      const originPackage = origin && inspectCreationCandidate(origin.kind, origin.files);
      const change =
        input.memberTarget && origin
          ? {
              fromId: origin.id,
              target: input.memberTarget,
              source:
                origin === base ? basePackage! : inspectCreationCandidate(origin.kind, origin.files)
            }
          : undefined;
      if (input.memberTarget && !change) throw new CreationProblem(409, '请先选择要创作的插件包。');
      const targetKind = change
        ? requireCreationMemberTarget(change.source, change.target)
        : input.kind;
      const mode = change?.target.mode ?? (origin ? 'optimize' : 'create');
      const prepare = (files: KeeCoCreationFile[]) => {
        let candidate = inspectCreationCandidate(input.kind, files);
        if (originPackage) {
          if (
            originPackage.key !== candidate.key ||
            originPackage.supply.packageKey !== candidate.supply.packageKey
          )
            throw new CreationProblem(409, '改进版本必须保留原资源的清单和包标识。');
          if (!creationFileChanges(originPackage.files, candidate.files).length)
            throw new CreationProblem(409, '改进没有改变候选文件，请完成用户要求的改动。');
          if (originPackage.version === candidate.version)
            candidate = inspectCreationCandidate(input.kind, advanceCreationVersion(candidate));
        }
        publisher.validate(candidate);
        const memberChange = change && {
          fromId: change.fromId,
          target: change.target,
          memberKey: validateCreationMemberChange(change.source, candidate, change.target)
        };
        return { candidate, memberChange };
      };
      const startedAt = Date.now();
      const receipt: NonNullable<KeeCoCreationCandidate['generation']> = {
        durationMs: 0,
        modelCalls: 0,
        repairCount: 0,
        usageComplete: true,
        attempts: []
      };
      const run = async (files: KeeCoCreationFile[], diagnostic?: string) => {
        signal?.throwIfAborted();
        await requireSession(actor, sessionId);
        receipt.modelCalls++;
        receipt.repairCount = receipt.modelCalls - 1;
        const attempt: KeeCoCreationAttempt = { durationMs: 0 };
        receipt.attempts!.push(attempt);
        const callStartedAt = Date.now();
        let reported = false;
        try {
          return await options.generate({
            actor,
            sessionId,
            kind: input.kind,
            targetKind,
            mode,
            brief: input.brief,
            files,
            requestId: randomUUID(),
            ...(signal ? { signal } : {}),
            onUsage(usage) {
              reported = true;
              if (usage.promptTokens !== undefined) attempt.promptTokens = usage.promptTokens;
              if (usage.completionTokens !== undefined)
                attempt.completionTokens = usage.completionTokens;
              receipt.modelId = usage.modelId;
              receipt.usageComplete &&=
                usage.promptTokens !== undefined && usage.completionTokens !== undefined;
              if (usage.promptTokens !== undefined)
                receipt.promptTokens = (receipt.promptTokens ?? 0) + usage.promptTokens;
              if (usage.completionTokens !== undefined)
                receipt.completionTokens = (receipt.completionTokens ?? 0) + usage.completionTokens;
            },
            ...(change ? { memberTarget: change.target } : {}),
            ...(diagnostic ? { diagnostic } : {})
          });
        } finally {
          attempt.durationMs = Date.now() - callStartedAt;
          if (!reported) receipt.usageComplete = false;
        }
      };
      const original = previous?.files ?? base?.files ?? [];
      let prepared: ReturnType<typeof prepare>;
      if (input.edits) {
        let updated: KeeCoCreationFile[];
        try {
          updated = applyCreationEdits(original, input.edits);
        } catch (error) {
          if (error instanceof CreationOutputError)
            throw new CreationProblem(409, error.diagnostic);
          throw error;
        }
        if (!creationFileChanges(original, updated).length)
          throw new CreationProblem(409, '替换后的内容没有变化。');
        prepared = prepare(updated);
        receipt.promptTokens = 0;
        receipt.completionTokens = 0;
      } else {
        prepared = await generateValidatedCreation({
          original,
          preserveOriginal: !!change,
          onFailure(failure) {
            receipt.attempts!.at(-1)!.failure = failure;
          },
          generate: run,
          prepare
        });
      }
      const { candidate, memberChange } = prepared;
      receipt.durationMs = Date.now() - startedAt;
      await requireSession(actor, sessionId);
      signal?.throwIfAborted();
      if (base && (await publisher.fingerprint(actor, base.kind, base.release)) !== baseFingerprint)
        throw new CreationProblem(409, '创作过程中基线已更新，请从最新发布版开始。');
      const id = newEntityId();
      const digest = creationReviewDigest(
        candidate,
        baseId,
        baseFingerprint,
        sessionId,
        memberChange,
        input.brief
      );
      await db.coordinate(`keeco-creation-session:${sessionId}`, async () => {
        if (
          (await sessionHead(actor, sessionId)) !== head ||
          (previous && (await draft(actor, previous.id)).release)
        )
          throw new CreationProblem(409, '会话已有新的候选，请重新审阅。');
        await db.query(
          `INSERT INTO keeco_creation_candidates
      (id, tenant_id, owner_user_id, kind, files, base_id, base_fingerprint, digest, title, version, session_id, member_change, brief, generation, previous_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            ...scope(actor),
            input.kind,
            JSON.stringify(candidate.files),
            baseId,
            baseFingerprint,
            digest,
            candidate.title,
            candidate.version,
            sessionId,
            memberChange ? JSON.stringify(memberChange) : null,
            input.brief,
            JSON.stringify(receipt),
            previous?.id ?? null
          ]
        );
      });
      return view(
        actor,
        {
          ...input,
          baseId,
          generation: receipt,
          files: candidate.files,
          id,
          digest,
          baseFingerprint,
          release: null,
          sessionId,
          ...(memberChange ? { memberChange } : {})
        },
        candidate,
        base
      );
    };
    if (!input.requestKey) return work();
    const requestScope = [...scope(actor), sessionId, input.requestKey];
    const inputDigest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return db.coordinate(`keeco-creation-request:${JSON.stringify(requestScope)}`, async () => {
      await requireSession(actor, sessionId);
      signal?.throwIfAborted();
      const saved = (
        await db.query(
          `SELECT * FROM keeco_creation_requests
        WHERE tenant_id=? AND owner_user_id=? AND session_id=? AND request_key=?`,
          requestScope
        )
      ).rows[0];
      if (saved) {
        if (saved.input_digest !== inputDigest)
          throw new CreationProblem(409, '同一次创作请求不能更换内容。');
        if (saved.candidate_id) return candidateById(actor, String(saved.candidate_id));
        throw new CreationProblem(
          409,
          saved.error
            ? String(saved.error)
            : '此前请求尚未完成或已中断，请先检查当前候选；确认继续时发起新的请求。'
        );
      }
      await db.query(
        `INSERT INTO keeco_creation_requests
        (tenant_id, owner_user_id, session_id, request_key, input_digest) VALUES (?, ?, ?, ?, ?)`,
        [...requestScope, inputDigest]
      );
      try {
        const candidate = await work();
        await db.query(
          `UPDATE keeco_creation_requests SET candidate_id=?
          WHERE tenant_id=? AND owner_user_id=? AND session_id=? AND request_key=?`,
          [candidate.id, ...requestScope]
        );
        return candidate;
      } catch (error) {
        await db.query(
          `UPDATE keeco_creation_requests SET error=?
          WHERE tenant_id=? AND owner_user_id=? AND session_id=? AND request_key=?`,
          [
            error instanceof Error ? error.message.slice(0, 1200) : '创作请求未完成。',
            ...requestScope
          ]
        );
        throw error;
      }
    });
  }
  app.post(
    `${sessionPath}/candidates`,
    route(async (actor, request) =>
      generateCandidate(
        actor,
        z.object({ sessionId: uuid }).parse(request.params).sessionId,
        request.body
      )
    )
  );

  app.post(
    `${sessionPath}/candidates/:id/publish`,
    route(async (actor, request) => {
      const sessionId = await requireSession(
        actor,
        z.object({ sessionId: uuid }).parse(request.params).sessionId
      );
      const id = z.object({ id: uuid }).parse(request.params).id;
      const { digest } = approval.parse(request.body);
      const initial = await draft(actor, id);
      if (initial.sessionId !== sessionId) throw new CreationProblem(404, '候选不属于当前会话。');
      const packageKey = inspectCreationCandidate(initial.kind, initial.files).supply.packageKey;
      return db.coordinate(`keeco-creation-session:${sessionId}`, () =>
        db.coordinate(
          `keeco-creation:${JSON.stringify([...scope(actor), initial.kind, packageKey])}`,
          async () => {
            const current = await draft(actor, id);
            const candidate = inspectCreationCandidate(current.kind, current.files);
            if (
              current.digest !== digest ||
              creationReviewDigest(
                candidate,
                current.baseId,
                current.baseFingerprint,
                sessionId,
                current.memberChange,
                current.brief
              ) !== digest
            )
              throw new CreationProblem(409, '候选内容已变化，请重新审阅。');
            if (current.release) return current.release;
            if ((await sessionHead(actor, sessionId)) !== current.id)
              throw new CreationProblem(409, '会话已有新的候选，请重新审阅。');
            publisher.validate(candidate);
            const base = await baseline(actor, current.kind, current.baseId);
            if (
              base &&
              (
                await db.query(
                  `SELECT 1 FROM keeco_creation_candidates
        WHERE tenant_id=? AND owner_user_id=? AND base_id=? AND release IS NOT NULL`,
                  [...scope(actor), base.id]
                )
              ).rows.length
            )
              throw new CreationProblem(409, '此基线已发布新版本，请重新选择。');
            const destination = await publisher.publish({
              actor,
              candidate,
              id,
              baseline: base?.release ?? null,
              fingerprint: current.baseFingerprint
            });
            const release = {
              id,
              ...destination,
              kind: current.kind,
              title: candidate.title,
              version: candidate.version
            };
            await db.query(
              'UPDATE keeco_creation_candidates SET release=? WHERE id=? AND tenant_id=? AND owner_user_id=?',
              [JSON.stringify(release), id, ...scope(actor)]
            );
            return release;
          }
        )
      );
    })
  );
  return {
    current: currentCandidate,
    generate: generateCandidate,
    async sources(actor: Actor, sessionId: string, kind: KeeCoCreationKind) {
      await requireSession(actor, sessionId);
      return publisher.sources(actor, kind);
    },
    async importSource(actor: Actor, sessionId: string, value: unknown) {
      await requireSession(actor, sessionId);
      return importSource(actor, value);
    }
  };
}
