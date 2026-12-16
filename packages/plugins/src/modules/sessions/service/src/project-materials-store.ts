import { newEntityId } from '@keeco/ids';
import { defineTable, type EngineValue } from '@keeco/storage/driver';
import type { ProjectMaterialView } from '@keeco/contracts';
import { requireDefaultSessionsHash } from './platform-hash.js';
import { ProjectError } from './project-errors.js';
import type {
  ProjectActor,
  ProjectMaterialDocument,
  ProjectMaterialStore
} from './project-store.js';
import { isExpectationFailure, type SqlProjects } from './projects-store.js';
import { itemInRecovery, type ConversationRecovery } from './recovery/model.js';

type Row = Record<string, EngineValue>;

/** The current head of the material's document, read from the project owner's own revisions. */
const MATERIAL = `SELECT pm.*,(SELECT max(dr.version) FROM document_revisions dr, projects po
    WHERE po.id=pm.project_id AND po.tenant_id=pm.tenant_id AND dr.tenant_id=pm.tenant_id
      AND dr.document_id=pm.document_id AND dr.owner_user_id=po.owner_user_id) AS head_version
  FROM project_materials pm`;

/** The actor's own live session, linked to a project the actor owns. */
const LINKED = `FROM project_sessions ps
  JOIN sessions s ON s.id=ps.session_id AND s.tenant_id=ps.tenant_id
  JOIN projects p ON p.id=ps.project_id AND p.tenant_id=ps.tenant_id
  WHERE ps.session_id=? AND ps.tenant_id=? AND s.owner_type='human' AND s.owner_id=?
    AND s.lifecycle<>'tombstoned' AND p.owner_user_id=?`;

const SEARCH_PAGE = 200;

const instant = (value: EngineValue | undefined) => new Date(String(value)).toISOString();

function json(value: EngineValue | undefined): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && !(value instanceof Uint8Array)) return value;
  try {
    return JSON.parse(
      typeof value === 'string' ? value : new TextDecoder().decode(value as Uint8Array)
    );
  } catch {
    return null;
  }
}

const field = (value: unknown, key: string): unknown =>
  value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;

const textOf = (...values: unknown[]) => values.find((value) => typeof value === 'string');

function materialView(r: Row): ProjectMaterialView {
  const current = r['head_version'] === null ? null : Number(r['head_version']);
  const pinned = Number(r['pinned_version']);
  return {
    id: String(r['id']),
    projectId: String(r['project_id']),
    kind: 'document',
    documentId: String(r['document_id']),
    title: String(r['title']),
    format: String(r['format']),
    pinnedVersion: pinned,
    pinnedDigest: String(r['pinned_digest']),
    lifecycle: r['removed_at'] === null ? 'active' : 'removed',
    source: current === null ? 'missing' : current > pinned ? 'revised' : 'current',
    currentVersion: current,
    addedAt: instant(r['added_at']),
    removedAt: r['removed_at'] === null ? null : instant(r['removed_at'])
  };
}

/** Excerpt window around the first case-insensitive match, honestly bounded. */
function excerptOf(text: string, query: string): string {
  if (!text) return '';
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  if (at < 0) return text.slice(0, 280);
  const start = Math.max(0, at - 80);
  return (start > 0 ? '…' : '') + text.slice(start, start + 360);
}

const marks = (count: number) => Array.from({ length: count }, () => '?').join(',');

/** Project materials pinned to document revisions, on any engine. */
export class SqlProjectMaterials implements ProjectMaterialStore {
  private ready = false;

  constructor(private readonly projects: SqlProjects) {}

  private get engine() {
    return this.projects.engine;
  }

  private async available(): Promise<boolean> {
    if (!this.ready)
      this.ready = (
        await Promise.all(
          ['projects', 'project_sessions', 'project_materials', 'document_revisions'].map(
            async (table) => (await this.engine.describe(table)).length > 0
          )
        )
      ).every(Boolean);
    return this.ready;
  }

  private async requireAvailable() {
    if (!(await this.available()))
      throw new ProjectError('project_unavailable', '项目资料等待服务更新。');
  }

  /** The owned project, refused when its materials cannot change here. */
  private async project(actor: ProjectActor, projectId: string, writable: boolean) {
    const project = await this.projects.get(actor, projectId);
    if (project.localFolder)
      throw new ProjectError(
        'project_unavailable',
        '本地代码文件读写尚未启用；不会将操作转写到项目资料文件区。'
      );
    if (writable && project.lifecycle !== 'active')
      throw new ProjectError('project_archived', '项目已归档，恢复后再添加资料。');
    return project;
  }

  async list(actor: ProjectActor, projectId: string): Promise<ProjectMaterialView[]> {
    await this.requireAvailable();
    await this.projects.get(actor, projectId);
    const rows = (
      await this.engine.query(
        `${MATERIAL} WHERE pm.tenant_id=? AND pm.project_id=?
          ORDER BY CASE WHEN pm.removed_at IS NULL THEN 0 ELSE 1 END,pm.added_at DESC,pm.id LIMIT 200`,
        [actor.tenantId, projectId]
      )
    ).rows;
    return rows.map(materialView);
  }

  async add(
    actor: ProjectActor,
    projectId: string,
    input: { documentId: string; commandKey: string },
    resolveDocument: (documentId: string) => Promise<ProjectMaterialDocument | null>
  ): Promise<ProjectMaterialView> {
    await this.requireAvailable();
    return this.engine.coordinate(
      `project-material:${actor.tenantId}:${actor.userId}`,
      async () => {
        const project = await this.project(actor, projectId, true);
        const digest = requireDefaultSessionsHash().sha256Hex(
          JSON.stringify([projectId, input.documentId])
        );
        const prior = await this.priorCommand(this.engine, actor, input.commandKey);
        if (prior) return this.replay(actor, projectId, prior, digest);
        const document = await resolveDocument(input.documentId);
        if (!document || !Number.isInteger(document.version) || document.version < 1)
          throw new ProjectError('project_denied', '资料不可读或不存在。');
        const guards = await this.projects.accessGuards(actor, projectId, project.revision, true);
        const now = new Date().toISOString();
        try {
          const outcome = await this.engine.transact(async (tx) => {
            await tx.lock(this.projects.commandLock(actor, input.commandKey));
            const raced = await this.priorCommand(tx, actor, input.commandKey);
            if (raced) return { raced };
            await tx.guard(guards);
            const [material] = await tx.transaction([
              {
                sql: `INSERT INTO project_materials(id,tenant_id,project_id,document_id,pinned_version,pinned_digest,format,title,added_by,added_at,removed_at)
                  VALUES(?,?,?,?,?,?,?,?,?,?,NULL)
                  ON CONFLICT(tenant_id,project_id,document_id) DO UPDATE SET
                    pinned_version=excluded.pinned_version,pinned_digest=excluded.pinned_digest,
                    format=excluded.format,title=excluded.title,added_by=excluded.added_by,
                    added_at=excluded.added_at,removed_at=NULL
                  RETURNING id`,
                params: [
                  newEntityId(),
                  actor.tenantId,
                  projectId,
                  input.documentId,
                  document.version,
                  document.digest,
                  document.format,
                  (document.sourceName || input.documentId).slice(0, 300),
                  actor.userId,
                  now
                ],
                expectRows: 1
              }
            ]);
            const materialId = String(material!.rows[0]!['id']);
            await tx.query(
              'INSERT INTO project_material_commands(tenant_id,owner_user_id,command_key,digest,material_id) VALUES(?,?,?,?,?)',
              [actor.tenantId, actor.userId, input.commandKey, digest, materialId]
            );
            const row = await this.material(tx, actor, projectId, materialId);
            if (!row) throw new ProjectError('project_denied', '资料不可访问。');
            return { row };
          });
          return 'raced' in outcome
            ? this.replay(actor, projectId, outcome.raced!, digest)
            : materialView(outcome.row);
        } catch (error) {
          throw isExpectationFailure(error) ? changed() : error;
        }
      }
    );
  }

  async remove(actor: ProjectActor, projectId: string, materialId: string): Promise<void> {
    await this.requireAvailable();
    const project = await this.project(actor, projectId, false);
    const guards = await this.projects.accessGuards(actor, projectId, project.revision, false);
    try {
      await this.engine.transact(async (tx) => {
        await tx.guard(guards);
        const removed = await tx.query(
          'UPDATE project_materials SET removed_at=coalesce(removed_at,?) WHERE tenant_id=? AND project_id=? AND id=? RETURNING id',
          [new Date().toISOString(), actor.tenantId, projectId, materialId]
        );
        if (!removed.rows.length) throw new ProjectError('project_denied', '资料不存在。');
      });
    } catch (error) {
      throw isExpectationFailure(error) ? changed() : error;
    }
  }

  /** Resolves the material a run may read: the actor's session → owned project → active material. */
  async forRead(
    actor: ProjectActor,
    sessionId: string,
    materialId: string
  ): Promise<
    | {
        project: { id: string; lifecycle: 'active' | 'archived' };
        material: {
          id: string;
          documentId: string;
          pinnedVersion: number;
          pinnedDigest: string;
          format: string;
          title: string;
        };
      }
    | { unavailable: 'projects_unavailable' | 'material_removed' }
    | null
  > {
    if (!(await this.available())) return { unavailable: 'projects_unavailable' };
    const owner = await this.projects.ownership(actor);
    if (!owner) return null;
    const row = (
      await this.engine.query(
        `SELECT pm.id,pm.document_id,pm.pinned_version,pm.pinned_digest,pm.format,pm.title,pm.removed_at,
            p.id AS project_id,p.lifecycle AS project_lifecycle
          FROM project_materials pm
          JOIN project_sessions ps ON ps.tenant_id=pm.tenant_id AND ps.project_id=pm.project_id
          JOIN sessions s ON s.id=ps.session_id AND s.tenant_id=ps.tenant_id
          JOIN projects p ON p.id=pm.project_id AND p.tenant_id=pm.tenant_id
          WHERE pm.tenant_id=? AND pm.id=? AND ps.session_id=? AND s.owner_type='human' AND s.owner_id=?
            AND s.lifecycle<>'tombstoned' AND p.owner_user_id=? AND p.${owner.column}=?`,
        [actor.tenantId, materialId, sessionId, actor.userId, actor.userId, owner.id]
      )
    ).rows[0];
    if (!row) return null;
    if (row['removed_at'] !== null) return { unavailable: 'material_removed' };
    return {
      project: {
        id: String(row['project_id']),
        lifecycle: row['project_lifecycle'] as 'active' | 'archived'
      },
      material: {
        id: String(row['id']),
        documentId: String(row['document_id']),
        pinnedVersion: Number(row['pinned_version']),
        pinnedDigest: String(row['pinned_digest']),
        format: String(row['format']),
        title: String(row['title'])
      }
    };
  }

  /**
   * On-demand retrieval across the project's other sessions. Only the project
   * owner's own sessions are searched, recovered turns stay hidden, and each
   * hit carries locatable ids, never a merged "project memory".
   */
  async searchSessions(
    actor: ProjectActor,
    sessionId: string,
    query: string,
    limit = 10
  ): Promise<
    | {
        project: { id: string; name: string };
        hits: {
          sessionId: string;
          sessionTitle: string;
          itemId: string;
          kind: string;
          excerpt: string;
          updatedAt: string;
        }[];
      }
    | { unavailable: 'projects_unavailable' }
    | null
  > {
    if (!(await this.available())) return { unavailable: 'projects_unavailable' };
    const owner = await this.projects.ownership(actor);
    if (!owner) return null;
    const project = (
      await this.engine.query(`SELECT p.id,p.name ${LINKED} AND p.${owner.column}=?`, [
        sessionId,
        actor.tenantId,
        actor.userId,
        actor.userId,
        owner.id
      ])
    ).rows[0];
    if (!project) return null;
    const projectId = String(project['id']);
    const take = Math.min(Math.max(limit, 1), 20);
    const needle = query.toLowerCase();
    const sessions = (
      await this.engine.query(
        `SELECT s.id,s.title FROM project_sessions ps
          JOIN sessions s ON s.id=ps.session_id AND s.tenant_id=ps.tenant_id
          WHERE ps.tenant_id=? AND ps.project_id=? AND ps.session_id<>? AND s.lifecycle<>'tombstoned'
            AND s.owner_type='human' AND s.owner_id=?
          ORDER BY s.updated_at DESC,s.id DESC`,
        [actor.tenantId, projectId, sessionId, actor.userId]
      )
    ).rows;
    const hits: {
      sessionId: string;
      sessionTitle: string;
      itemId: string;
      kind: string;
      excerpt: string;
      updatedAt: string;
    }[] = [];
    for (const session of sessions) {
      const id = String(session['id']);
      const restored = (
        await this.engine.query(
          `SELECT payload FROM session_events WHERE session_id=? AND type='session.conversation_restored'
            ORDER BY seq DESC LIMIT 1`,
          [id]
        )
      ).rows[0];
      const recovery = field(json(restored?.['payload']), 'recovery') as
        ConversationRecovery | undefined;
      let after: { seq: number; id: string } | null = null;
      while (hits.length < take) {
        const items: Row[] = (
          await this.engine.query(
            `SELECT id,kind,payload,updated_at,through_seq FROM session_items
              WHERE session_id=? AND tenant_id=? AND kind IN ('user_message','agent_message') AND audience='members'
                AND (CAST(? AS TEXT) IS NULL OR through_seq<? OR (through_seq=? AND id<?))
              ORDER BY through_seq DESC,id DESC LIMIT ${SEARCH_PAGE}`,
            [
              id,
              actor.tenantId,
              after?.seq ?? null,
              after?.seq ?? null,
              after?.seq ?? null,
              after?.id ?? null
            ]
          )
        ).rows;
        if (!items.length) break;
        const last = items.at(-1)!;
        after = { seq: Number(last['through_seq']), id: String(last['id']) };
        const visible = items
          .map((item) => ({ item, payload: json(item['payload']) }))
          .filter(
            ({ item, payload }) =>
              !recovery || !itemInRecovery(recovery, payload, Number(item['through_seq']))
          );
        const texts = await this.messageTexts(actor, id, visible);
        for (const { item } of visible) {
          const detail = texts.get(String(item['id'])) ?? '';
          if (!detail.toLowerCase().includes(needle)) continue;
          hits.push({
            sessionId: id,
            sessionTitle: String(session['title']),
            itemId: String(item['id']),
            kind: String(item['kind']),
            excerpt: excerptOf(detail, query),
            updatedAt: instant(item['updated_at'])
          });
          if (hits.length >= take) break;
        }
        if (items.length < SEARCH_PAGE) break;
      }
      if (hits.length >= take) break;
    }
    return { project: { id: projectId, name: String(project['name']) }, hits };
  }

  /**
   * A message's text: a user message's input content, an agent message's
   * completed model receipt, then the item's own text or detail.
   */
  private async messageTexts(
    actor: ProjectActor,
    sessionId: string,
    items: readonly { item: Row; payload: unknown }[]
  ): Promise<Map<string, string>> {
    const inputIds = new Set<string>();
    const runIds = new Set<string>();
    const callIds = new Set<string>();
    for (const { item, payload } of items) {
      if (item['kind'] === 'user_message') {
        const inputId = field(payload, 'inputId');
        if (typeof inputId === 'string') inputIds.add(inputId);
      } else {
        const runId = field(payload, 'runId');
        const callId = field(payload, 'callId');
        if (typeof runId === 'string' && typeof callId === 'string') {
          runIds.add(runId);
          callIds.add(callId);
        }
      }
    }
    const inputs = new Map<string, unknown>();
    if (inputIds.size)
      for (const row of (
        await this.engine.query(
          `SELECT id,content FROM session_inputs WHERE session_id=? AND tenant_id=? AND id IN (${marks(inputIds.size)})`,
          [sessionId, actor.tenantId, ...inputIds]
        )
      ).rows)
        inputs.set(String(row['id']), json(row['content']));
    const receipts = new Map<string, unknown>();
    if (runIds.size)
      for (const row of (
        await this.engine.query(
          `SELECT c.run_id,c.call_id,c.receipt FROM agent_call_correlations c
            JOIN agent_runs ar ON ar.id=c.run_id
            WHERE ar.session_id=? AND ar.tenant_id=? AND c.kind='model' AND c.dispatch_state='completed'
              AND c.run_id IN (${marks(runIds.size)}) AND c.call_id IN (${marks(callIds.size)})`,
          [sessionId, actor.tenantId, ...runIds, ...callIds]
        )
      ).rows)
        receipts.set(
          JSON.stringify([String(row['run_id']), String(row['call_id'])]),
          json(row['receipt'])
        );
    const texts = new Map<string, string>();
    for (const { item, payload } of items) {
      const own = [field(payload, 'text'), field(payload, 'detail')];
      let detail: string | undefined;
      if (item['kind'] === 'user_message') {
        const inputId = field(payload, 'inputId');
        detail = textOf(
          field(typeof inputId === 'string' ? inputs.get(inputId) : null, 'text'),
          ...own
        );
      } else {
        const receipt = receipts.get(
          JSON.stringify([field(payload, 'runId'), field(payload, 'callId')])
        );
        const blocks = field(receipt, 'blocks');
        const blockText = Array.isArray(blocks)
          ? blocks
              .filter((block) => field(block, 'type') === 'text')
              .map((block) => field(block, 'text'))
              .filter((value): value is string => typeof value === 'string')
          : [];
        detail = textOf(
          blockText.length ? blockText.join('') : undefined,
          field(field(receipt, 'result'), 'text'),
          ...own
        );
      }
      texts.set(String(item['id']), detail ?? '');
    }
    return texts;
  }

  private async priorCommand(
    reader: Pick<SqlProjects['engine'], 'query'>,
    actor: ProjectActor,
    commandKey: string
  ) {
    return (
      await reader.query(
        'SELECT digest,material_id FROM project_material_commands WHERE tenant_id=? AND owner_user_id=? AND command_key=?',
        [actor.tenantId, actor.userId, commandKey]
      )
    ).rows[0];
  }

  private async replay(actor: ProjectActor, projectId: string, prior: Row, digest: string) {
    if (prior['digest'] !== digest)
      throw new ProjectError('project_conflict', '这次添加请求的内容已变化。');
    const row = await this.material(this.engine, actor, projectId, String(prior['material_id']));
    if (!row) throw new ProjectError('project_denied', '资料不可访问。');
    return materialView(row);
  }

  private async material(
    reader: Pick<SqlProjects['engine'], 'query'>,
    actor: ProjectActor,
    projectId: string,
    materialId: string
  ) {
    return (
      await reader.query(`${MATERIAL} WHERE pm.tenant_id=? AND pm.project_id=? AND pm.id=?`, [
        actor.tenantId,
        projectId,
        materialId
      ])
    ).rows[0];
  }
}

const changed = () => new ProjectError('project_conflict', '项目已变化，请刷新后重试。');

export const projectMaterialsTable = defineTable({
  name: 'project_materials',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    project_id: { type: 'text' },
    kind: { type: 'text' },
    document_id: { type: 'text' },
    pinned_version: { type: 'integer' },
    pinned_digest: { type: 'text' },
    format: { type: 'text' },
    title: { type: 'text' },
    added_by: { type: 'text' },
    added_at: { type: 'timestamp' },
    removed_at: { type: 'timestamp', nullable: true }
  },
  unique: [['tenant_id', 'project_id', 'document_id']],
  indexes: [
    { name: 'project_materials_project', columns: ['tenant_id', 'project_id', 'added_at', 'id'] }
  ]
});

export const projectMaterialCommandsTable = defineTable({
  name: 'project_material_commands',
  columns: {
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    command_key: { type: 'text' },
    digest: { type: 'text' },
    material_id: { type: 'text' }
  },
  unique: [['tenant_id', 'owner_user_id', 'command_key']]
});
