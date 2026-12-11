import { createHash } from 'node:crypto';
import {
  currentCapabilityId,
  projectFilePathSchema,
  PEER_RESOURCE_MAX_BYTES,
  SESSION_PROJECT_FILE_PREFIX,
  sessionProjectFileReference,
  type SessionItemView,
  type SessionResourceLink
} from '@keeco/contracts';
import { projectRefusalStatus } from '@keeco/contracts/project-routes';
import {
  contentSourceInputSeq,
  contentVisible,
  readingPositionOf,
  ProjectError,
  type ProjectActor,
  type ProjectFileStore,
  type SessionProjectionStore,
  type SessionResources,
  type SessionStore
} from '@keeco/plugins/sessions';
import { z } from 'zod';
import type { SessionEventRouteOptions } from './session-events.js';

type ResourceArgs = Parameters<SessionResources['read']>;
type ProjectFiles = Pick<ProjectFileStore, 'readBytes'>;
type Options = {
  store: Pick<SessionStore, 'getSession' | 'listMemberships'> &
    Pick<SessionProjectionStore, 'listItems' | 'listProjectFileReceipts'>;
  hydrateItems?: SessionEventRouteOptions['hydrateItems'];
  projectId(actor: ProjectActor, sessionId: string): Promise<string | null>;
  withProjectFiles<T>(actor: ProjectActor, read: (files: ProjectFiles) => Promise<T>): Promise<T>;
};

const savedFile = z.object({
  path: projectFilePathSchema,
  lifecycle: z.literal('alive'),
  version: z.number().int().positive(),
  sizeBytes: z.number().int().nonnegative().optional(),
  digest: z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/)
});
const object = (value: unknown): Record<string, unknown> | undefined => {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
};

function receiptFile(value: unknown) {
  const row = object(value);
  if (
    !row ||
    row.externalActivity ||
    (row.lastEventType !== undefined && row.lastEventType !== 'call.updated') ||
    row.status !== 'succeeded' ||
    typeof row.tool !== 'string' ||
    !['workspace.files.write', 'workspace.files.edit'].includes(currentCapabilityId(row.tool))
  )
    return;
  const receipt = object(row.receipt ?? row.detail);
  if (!receipt || (receipt.kind && receipt.kind !== 'tool') || receipt.error || receipt.reason)
    return;
  const parameters = object(receipt.parameters);
  if (parameters?.operation && parameters.operation !== row.tool) return;
  const output = object(receipt.output);
  if (!output || (output.isError !== undefined && output.isError !== false) || output.error) return;
  const result = output.isError === false ? object(output.value ?? output.content) : output;
  const file = savedFile.safeParse(result?.file);
  return file.success ? file.data : undefined;
}

export class PeerSessionProjectFiles {
  constructor(private readonly options: Options) {}

  private async visibility(scope: ResourceArgs[0], actor: ResourceArgs[1], sessionId: string) {
    if (actor.type !== 'human') return;
    const { store } = this.options;
    const session = await store.getSession(scope, sessionId);
    if (!session || session.lifecycle === 'tombstoned') return;
    const members = await store.listMemberships(scope, sessionId);
    const position = readingPositionOf(session, members, actor.type, actor.id);
    if (!position) return;
    const ceiling = actor.resourceAudience && { ...position, audience: actor.resourceAudience };
    return (item: SessionItemView) => {
      const seq = contentSourceInputSeq(item.payload);
      return (
        item.kind === 'call' &&
        item.sessionId === sessionId &&
        contentVisible(position, item.audience, seq) &&
        (!ceiling || contentVisible(ceiling, item.audience, seq))
      );
    };
  }

  private async visibleReceipt([scope, actor, sessionId, resourceId, versionRef]: ResourceArgs) {
    if (!resourceId.startsWith(SESSION_PROJECT_FILE_PREFIX)) return;
    const itemId = resourceId.slice(SESSION_PROJECT_FILE_PREFIX.length);
    if (!itemId) return;
    const { store, hydrateItems } = this.options;
    const visible = await this.visibility(scope, actor, sessionId);
    if (!visible) return;
    const [item] = await store.listItems(scope, sessionId, { itemIds: [itemId], limit: 1 });
    if (!item || item.itemId !== itemId || !visible(item)) return;
    const [view] = hydrateItems ? await hydrateItems(scope, [item]) : [item];
    const file = receiptFile(view?.payload);
    if (
      !file ||
      sessionProjectFileReference(itemId, file.version, file.digest).versionRef !== versionRef
    )
      return;
    return file;
  }

  async list(
    scope: ResourceArgs[0],
    actor: ResourceArgs[1],
    sessionId: string
  ): Promise<SessionResourceLink[]> {
    const principal = { tenantId: scope.tenantId, userId: actor.id };
    const visible = await this.visibility(scope, actor, sessionId);
    if (!visible) return [];
    const rows = (await this.options.store.listProjectFileReceipts(scope, sessionId)).filter(
      ({ item }) => visible(item)
    );
    if (!rows.length) return [];
    return this.options.withProjectFiles(principal, async () => {
      const projectId = await this.options.projectId(principal, sessionId);
      if (!projectId) return [];
      const current = await this.visibility(scope, actor, sessionId);
      if (!current || (await this.options.projectId(principal, sessionId)) !== projectId) return [];
      const byTurnAndPath = new Map<string, { version: number; link: SessionResourceLink }>();
      for (const { item, updatedAt } of rows) {
        if (!current(item)) continue;
        const file = receiptFile(item.payload);
        if (!file) continue;
        const sourceSeq = contentSourceInputSeq(item.payload);
        const answer = object(item.payload)?.answeringInputSeq;
        const answeringInputSeq =
          typeof answer === 'number' && Number.isSafeInteger(answer) && answer > 0
            ? answer
            : undefined;
        const key = JSON.stringify([answeringInputSeq ?? sourceSeq ?? item.itemId, file.path]);
        const prior = byTurnAndPath.get(key);
        if (
          prior &&
          (prior.version > file.version ||
            (prior.version === file.version && prior.link.linkedAt >= updatedAt))
        )
          continue;
        const reference = sessionProjectFileReference(item.itemId, file.version, file.digest);
        if (reference.resourceId.length > 200) continue;
        byTurnAndPath.set(key, {
          version: file.version,
          link: {
            ...reference,
            linkId: item.itemId,
            sourceRef: item.itemId,
            sessionId,
            relation: 'artifact_delivery',
            audience: item.audience,
            projectFilePath: file.path,
            linkedAt: updatedAt,
            unlinkedAt: null,
            ...(sourceSeq && sourceSeq > 0 ? { sourceInputSeq: sourceSeq } : {}),
            ...(answeringInputSeq ? { answeringInputSeq } : {})
          }
        });
      }
      return Array.from(byTurnAndPath.values(), (entry) => entry.link);
    });
  }

  async read(...args: ResourceArgs): ReturnType<SessionResources['read']> {
    const [scope, actor, sessionId] = args;
    const principal = { tenantId: scope.tenantId, userId: actor.id };
    const file = await this.visibleReceipt(args);
    if (!file) return null;
    if (file.sizeBytes !== undefined && file.sizeBytes > PEER_RESOURCE_MAX_BYTES)
      throw Object.assign(new Error('此文件超过移动预览的大小限制。'), {
        statusCode: 413,
        code: 'peer_resource_too_large'
      });
    return this.options.withProjectFiles(principal, async (files) => {
      const projectId = await this.options.projectId(principal, sessionId);
      if (!projectId || !files.readBytes) return null;
      const result = await files
        .readBytes(principal, projectId, file.path, file.version)
        .catch((error) => {
          if (error instanceof ProjectError)
            throw Object.assign(new Error(error.message), {
              statusCode: projectRefusalStatus(error.code),
              code: error.code
            });
          throw error;
        });
      const digest = file.digest.replace(/^sha256:/, '');
      if (
        result.file.lifecycle !== 'alive' ||
        result.file.path !== file.path ||
        result.file.version !== file.version ||
        result.file.digest !== digest ||
        createHash('sha256').update(result.bytes).digest('hex') !== digest
      )
        return null;
      const current = await this.visibleReceipt(args);
      if (
        !current ||
        current.path !== file.path ||
        (await this.options.projectId(principal, sessionId)) !== projectId
      )
        return null;
      return {
        bytes: result.bytes,
        digest: 'sha256:' + digest,
        contentLength: result.bytes.byteLength,
        name: file.path.split('/').at(-1)!
      };
    });
  }

  async describe(...args: ResourceArgs) {
    const content = await this.read(...args);
    if (!content) return null;
    const { bytes: _bytes, ...description } = content;
    return description;
  }
}
