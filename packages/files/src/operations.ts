import { z } from 'zod';
import { isPrivateArtifactPathSegment } from '@keeco/contracts';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { validDocumentSourceName } from '@keeco/document/portable';
export class FileError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}
export const filename = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(
    (value) =>
      validDocumentSourceName(value) &&
      utf8ByteLength(value) <= 255 &&
      !value.endsWith('.') &&
      !isPrivateArtifactPathSegment(value) &&
      !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(value)
  );
const pathNameKey = (name: string) => name.normalize('NFC').toLowerCase();
const source = z.object({
  kind: z.enum(['folder', 'document', 'attachment']),
  id: z.string().min(1).max(128)
});
export const fileOperation = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create-folder'), parentId: z.string().nullable(), name: filename }),
  z.object({ action: z.literal('create-file'), parentId: z.string().nullable(), name: filename }),
  z.object({ action: z.literal('rename'), source, name: filename }),
  z.object({ action: z.literal('copy'), source, parentId: z.string().nullable() }),
  z.object({
    action: z.literal('move'),
    source,
    parentId: z.string().nullable(),
    name: filename.optional()
  }),
  z.object({ action: z.literal('delete'), source })
]);
export type FileSource = z.infer<typeof source>;
export type FileEntry = FileSource & { name: string; parentId: string | null };
export interface FileOperationStore {
  info(source: FileSource): Promise<FileEntry>;
  all(parentId: string | null): Promise<FileEntry[]>;
  ancestors(parentId: string | null): Promise<{ id: string; name: string }[]>;
  createFolder(parentId: string | null, name: string): Promise<{ id: string; name: string }>;
  createDocument(parentId: string | null, name: string): Promise<FileSource>;
  copyFile(source: FileSource, parentId: string | null, name: string): Promise<FileSource>;
  rename(source: FileSource, name: string): Promise<void>;
  move(source: FileSource, parentId: string | null): Promise<void>;
  remove(source: FileSource): Promise<void>;
  subtreeDepth(id: string): Promise<number>;
}
/** Both storage adapters execute this exact flow inside their atomic owner transaction. */
export async function runFileOperationWithStore(
  store: FileOperationStore,
  input: z.infer<typeof fileOperation>
) {
  let touched = 0;
  async function available(
    parentId: string | null,
    name: string,
    except?: FileSource,
    duplicate = false
  ) {
    const occupied = new Set(
      (await store.all(parentId))
        .filter((i) => i.id !== except?.id || i.kind !== except.kind)
        .map((i) => pathNameKey(i.name))
    );
    if (!occupied.has(pathNameKey(name))) return name;
    if (!duplicate) throw new FileError(409, '此文件夹已存在同名项目');
    const dot = name.lastIndexOf('.');
    const extension = dot > 0 ? name.slice(dot) : '';
    for (let n = 1; n < 10000; n++) {
      const suffix = ` - 副本${n === 1 ? '' : ` (${n})`}`;
      const budget = 255 - utf8ByteLength(suffix);
      const ext = utf8ByteLength(extension) < budget ? extension : '';
      const stem = ext ? name.slice(0, dot) : name;
      let cut = '';
      for (const char of stem) {
        if (utf8ByteLength(cut + char + ext) > budget) break;
        cut += char;
      }
      const next = cut + suffix + ext;
      if (!occupied.has(pathNameKey(next))) return next;
    }
    throw new FileError(409, '同名副本过多');
  }
  async function clone(
    source: FileSource,
    parentId: string | null,
    override?: string
  ): Promise<FileSource & { name: string }> {
    if (++touched > 2000) throw new FileError(400, '一次最多复制 2000 个项目，请分批操作');
    const original = await store.info(source),
      name = override ?? (await available(parentId, original.name, undefined, true));
    if (source.kind === 'folder') {
      const created = await store.createFolder(parentId, name);
      for (const child of await store.all(source.id)) await clone(child, created.id, child.name);
      return { ...created, kind: 'folder' };
    }
    return { ...(await store.copyFile(source, parentId, name)), name };
  }
  if (input.action === 'create-folder' || input.action === 'create-file') {
    await store.ancestors(input.parentId);
    await available(input.parentId, input.name);
    if (input.action === 'create-folder')
      return { ...(await store.createFolder(input.parentId, input.name)), kind: 'folder' };
    if (!/\.(txt|md)$/i.test(input.name))
      throw new FileError(400, '新建文件请使用 .txt 或 .md 扩展名');
    return { ...(await store.createDocument(input.parentId, input.name)), name: input.name };
  }
  const original = await store.info(input.source);
  if (input.action === 'rename') {
    await available(original.parentId, input.name, input.source);
    await store.rename(input.source, input.name);
    return { id: input.source.id };
  }
  if (input.action === 'copy' || input.action === 'move') {
    const ancestors = await store.ancestors(input.parentId);
    if (input.source.kind === 'folder' && ancestors.some((a) => a.id === input.source.id))
      throw new FileError(400, '不能将文件夹放入自身或其子文件夹');
    if (
      input.source.kind === 'folder' &&
      ancestors.length + 1 + (await store.subtreeDepth(input.source.id)) > 32
    )
      throw new FileError(400, '目录层级不能超过 32 层');
    if (input.action === 'copy') return clone(input.source, input.parentId);
    const targetName = input.action === 'move' ? (input.name ?? original.name) : original.name;
    await available(input.parentId, targetName, input.source);
    await store.move(input.source, input.parentId);
    if (targetName !== original.name) await store.rename(input.source, targetName);
    return { id: input.source.id };
  }
  async function remove(source: FileSource): Promise<void> {
    if (++touched > 2000) throw new FileError(400, '一次最多删除 2000 个项目，请分批操作');
    if (source.kind === 'folder')
      for (const child of await store.all(source.id)) await remove(child);
    await store.remove(source);
  }
  await remove(input.source);
  return { id: input.source.id };
}
