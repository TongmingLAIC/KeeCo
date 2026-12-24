import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type {
  ArtifactRecord,
  ArtifactService,
  OriginalFileAccess,
  SqlArtifactMetaStore
} from '@keeco/artifacts';
import {
  desktopOriginalChunkBytes,
  desktopOriginalFileSchema,
  type DesktopOriginalFile
} from '@keeco/contracts/desktop-host';
import { assertDocumentResources, type DocumentActor } from '@keeco/document';
import type { OutboundCredentialSealer } from '@keeco/identity';
import type { LocalHostKeyChannel } from './local-entry.js';
import {
  desktopProjectBindingSchema,
  type DesktopProjectAccess
} from './desktop-project-access.js';

type Owner = DocumentActor & { ownerId: string; deviceId: string };
type Host = Pick<
  LocalHostKeyChannel,
  'resolveOriginalFile' | 'confirmOriginalFile' | 'refreshOriginalFile' | 'readOriginalChunk'
>;
type CatalogReader = (
  actor: DocumentActor,
  id: string,
  maxBytes?: number,
  signal?: AbortSignal
) => Promise<{ name: string; mediaType: string; content: Buffer }>;
const grantSchema = z.union([
  desktopOriginalFileSchema.extend({ project: desktopProjectBindingSchema.optional() }),
  z.strictObject({ catalogId: z.uuidv7() })
]);
const unavailable = (
  statusCode = 409,
  message = '原文件已移动或无法访问，请检查路径和读取权限。'
) => Object.assign(new Error(message), { statusCode, applicationPublicMessage: message });

function matches(file: DesktopOriginalFile, info: BigIntStats) {
  const { original } = file;
  return (
    info.isFile() &&
    info.nlink === 1n &&
    info.ino !== 0n &&
    String(info.dev) === original.dev &&
    String(info.ino) === original.ino &&
    String(info.size) === original.size &&
    String(info.mtimeNs) === original.mtimeNs &&
    String(info.ctimeNs) === original.ctimeNs
  );
}

function sameLocation(grant: DesktopOriginalFile, file: DesktopOriginalFile) {
  return (
    !file.pending &&
    file.path === grant.path &&
    file.name === grant.name &&
    (grant.parent && file.parent
      ? isDeepStrictEqual(grant.parent, file.parent)
      : grant.original.dev === file.original.dev && grant.original.ino === file.original.ino)
  );
}

function budget(size: number, limit: number) {
  try {
    if (size > limit) throw unavailable();
    assertDocumentResources(size, '读取原文件');
  } catch {
    throw unavailable(413, '文件超过本机可处理的大小。');
  }
}

async function readFile(
  file: DesktopOriginalFile,
  host: Host,
  limit: number,
  signal?: AbortSignal
) {
  const { path, name, parent } = file;
  if (
    file.pending ||
    !isAbsolute(path) ||
    basename(path) !== name ||
    !name.trim() ||
    name.length > 500
  )
    throw unavailable(400, '文件名无效，请重新选择。');
  const check = async () => {
    signal?.throwIfAborted();
    if ((await realpath(path)) !== path) throw unavailable();
    if (parent) {
      const dir = await lstat(dirname(path), { bigint: true });
      if (!dir.isDirectory() || String(dir.dev) !== parent.dev || String(dir.ino) !== parent.ino)
        throw unavailable();
    }
    const info = await lstat(path, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.ino === 0n) throw unavailable();
    if (
      !parent &&
      (file.original.dev !== String(info.dev) || file.original.ino !== String(info.ino))
    )
      throw unavailable();
    return info;
  };
  try {
    if (file.scopedGrant !== undefined) {
      if (!host.readOriginalChunk) throw unavailable();
      const current = host.refreshOriginalFile ? await host.refreshOriginalFile(file) : file;
      if (!current?.scopedGrant || !sameLocation(file, current)) throw unavailable();
      const size = Number(current.original.size);
      budget(size, limit);
      const content = Buffer.alloc(size);
      for (let offset = 0; offset < size; offset += desktopOriginalChunkBytes) {
        signal?.throwIfAborted();
        const part = await host.readOriginalChunk(current, offset);
        if (part.byteLength !== Math.min(desktopOriginalChunkBytes, size - offset))
          throw unavailable();
        content.set(part, offset);
      }
      return content;
    }
    // Save-by-rename may replace the inode. Pin one snapshot only for this read.
    const info = await check();
    const size = Number(info.size);
    budget(size, limit);
    const current = {
      ...file,
      original: {
        dev: String(info.dev),
        ino: String(info.ino),
        size: String(info.size),
        mtimeNs: String(info.mtimeNs),
        ctimeNs: String(info.ctimeNs)
      }
    };
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      if (!matches(current, await handle.stat({ bigint: true }))) throw unavailable();
      const content = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(
          content,
          offset,
          Math.min(256 * 1024, size - offset),
          offset
        );
        if (!bytesRead) throw unavailable();
        offset += bytesRead;
      }
      if (
        !matches(current, await handle.stat({ bigint: true })) ||
        !matches(current, await check())
      )
        throw unavailable();
      return content;
    } finally {
      await handle.close();
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && 'applicationPublicMessage' in error) throw error;
    throw unavailable();
  }
}

export class DesktopOriginalFiles implements OriginalFileAccess {
  private catalog?: CatalogReader;

  constructor(
    private readonly host: Host,
    private readonly sealer: OutboundCredentialSealer,
    private readonly current: () => Promise<Owner | null>,
    private readonly meta: Pick<SqlArtifactMetaStore, 'originalGrants'>,
    private readonly projects: Pick<DesktopProjectAccess, 'resolve' | 'validate'>,
    private readonly service: () => ArtifactService
  ) {}

  attachCatalogReader(read: CatalogReader) {
    if (this.catalog) throw new Error('catalog_reader_already_attached');
    this.catalog = read;
  }

  async referenceCatalog(actor: DocumentActor, id: string) {
    if (!this.catalog) throw unavailable();
    await this.owner(actor);
    const grant = grantSchema.parse({ catalogId: id });
    const { name, mediaType, content } = await this.catalog(
      actor,
      id,
      this.service().maxObjectBytes
    );
    const record = await this.store(actor, name, mediaType, content, grant, 'catalog');
    return {
      id: record.id,
      name: record.name,
      mediaType: record.mediaType,
      sizeBytes: record.sizeBytes
    };
  }

  private async owner(actor: DocumentActor) {
    const owner = await this.current();
    if (!owner || owner.tenantId !== actor.tenantId || owner.userId !== actor.userId)
      throw unavailable(403, '当前账号没有该文件的读取权限。');
    return owner;
  }

  private async binding(record: ArtifactRecord) {
    const owner = await this.owner({ tenantId: record.tenantId, userId: record.createdBy });
    return Buffer.from(
      JSON.stringify([
        'original-file',
        owner.ownerId,
        owner.deviceId,
        record.tenantId,
        record.createdBy,
        record.id,
        record.name,
        record.mediaType,
        record.digest,
        record.sizeBytes
      ])
    );
  }

  private async unseal(locator: string, binding: Buffer) {
    const sealed = Buffer.from(locator.slice(locator.lastIndexOf('.') + 1), 'base64url').toString(
      'utf8'
    );
    const grant = grantSchema.parse(JSON.parse(await this.sealer.unseal(sealed, binding)));
    if ('pending' in grant && grant.pending) throw unavailable();
    return grant;
  }

  private async prior(actor: DocumentActor, tag: string, selection: DesktopOriginalFile) {
    for await (const record of this.meta.originalGrants(actor, tag)) {
      const binding = await this.binding(record);
      const file = await this.unseal(record.blobKey!, binding).catch(() => null);
      if (!file || 'catalogId' in file || file.project || !sameLocation(selection, file)) continue;
      if (!file.scopedGrant) return selection;
      const active = await this.host.refreshOriginalFile?.(file).catch(() => null);
      if (active?.scopedGrant && sameLocation(selection, active)) return active;
    }
    return null;
  }

  async reference(actor: DocumentActor, token: string, mediaType: string) {
    const owner = await this.owner(actor);
    const resolved = desktopOriginalFileSchema.safeParse(
      await this.host.resolveOriginalFile?.(token).catch(() => null)
    );
    if (!resolved.success) throw unavailable(403, '文件授权已失效，请重新选择。');
    const { pending, ...selected } = resolved.data;
    const project = await this.projects.resolve(actor, selected.path);
    const tag = createHash('sha256')
      .update(JSON.stringify([owner.ownerId, owner.deviceId, selected.path]))
      .digest('hex');
    let file: DesktopOriginalFile = selected;
    if (pending && !project) {
      const prior = await this.prior(actor, tag, selected);
      if (prior) file = prior;
      else {
        const result = desktopOriginalFileSchema.safeParse(
          await this.host.confirmOriginalFile?.(token).catch(() => null)
        );
        if (!result.success || !sameLocation(selected, result.data))
          throw unavailable(403, '已取消文件授权，未添加附件。');
        file = result.data;
      }
    }
    const validate = async () => {
      const active = await this.owner(actor);
      if (owner.ownerId !== active.ownerId || owner.deviceId !== active.deviceId)
        throw unavailable(403);
      if (project) await this.projects.validate(actor, file.path, project);
    };
    await validate();
    const content = await readFile(file, this.host, this.service().maxObjectBytes);
    await validate();
    const { id, name } = await this.store(
      actor,
      file.name,
      mediaType,
      content,
      project ? { ...file, project } : file,
      project ? 'project' : tag
    );
    return { id, artifactId: id, name, mediaType, content, originalFile: true as const };
  }

  private store(
    actor: DocumentActor,
    name: string,
    mediaType: string,
    content: Buffer,
    grant: z.infer<typeof grantSchema>,
    tag: string
  ) {
    return this.service().referenceOriginal({
      tenantId: actor.tenantId,
      createdBy: actor.userId,
      name,
      mediaType,
      content,
      seal: async (record) => {
        const sealed = await this.sealer.seal(JSON.stringify(grant), await this.binding(record));
        return tag + '.' + Buffer.from(sealed).toString('base64url');
      }
    });
  }

  async read(record: ArtifactRecord, locator: string, signal?: AbortSignal, maxBytes = Infinity) {
    const binding = await this.binding(record);
    const grant = await this.unseal(locator, binding).catch(() => {
      throw unavailable(403, '文件授权不可用，请重新选择。');
    });
    const actor = { tenantId: record.tenantId, userId: record.createdBy };
    if ('catalogId' in grant) {
      if (!this.catalog || grant.catalogId === record.id) throw unavailable();
      const current = await this.catalog(actor, grant.catalogId, maxBytes, signal).catch(
        (error: unknown) => {
          signal?.throwIfAborted();
          if (error instanceof Error && 'applicationPublicMessage' in error) throw error;
          throw unavailable();
        }
      );
      if (current.mediaType !== record.mediaType || !binding.equals(await this.binding(record)))
        throw unavailable();
      return current.content;
    }
    const { project, ...file } = grant;
    if (project) await this.projects.validate(actor, file.path, project);
    const bytes = await readFile(file, this.host, maxBytes, signal);
    if (!binding.equals(await this.binding(record))) throw unavailable(403);
    if (project) await this.projects.validate(actor, file.path, project);
    return bytes;
  }
}
