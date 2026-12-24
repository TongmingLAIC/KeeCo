import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, normalize, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { projectFilePathSchema } from '@keeco/contracts';
import type { LocalProjectFolders } from '@keeco/plugins/composition/libraries/workspace/folders';
import { allowedCodePath, type ProjectActor } from '@keeco/session';

export const desktopProjectBindingSchema = z.strictObject({
  ownerId: z.uuidv7(),
  projectId: z.uuidv7(),
  auxiliaryId: z.uuidv7().optional(),
  folderRevision: z.number().int().nonnegative(),
  root: z.string().refine(isAbsolute),
  device: z.string().min(1),
  inode: z.string().min(1),
  relativePath: projectFilePathSchema
});
export type DesktopProjectBinding = z.infer<typeof desktopProjectBindingSchema>;

function denied() {
  const message = '项目文件读取权限已变化或目录不可用，请检查项目设置。';
  return Object.assign(new Error(message), { statusCode: 403, applicationPublicMessage: message });
}

export class DesktopProjectAccess {
  constructor(
    private readonly current: () => Promise<(ProjectActor & { ownerId: string }) | null>,
    private readonly folders: () => Pick<LocalProjectFolders, 'projectFileRoot'> | undefined
  ) {}

  private async ownerId(actor: ProjectActor) {
    const owner = await this.current();
    if (!owner || owner.tenantId !== actor.tenantId || owner.userId !== actor.userId)
      throw denied();
    return owner.ownerId;
  }

  private async check(actor: ProjectActor, filePath: string, expected?: DesktopProjectBinding) {
    try {
      const ownerId = await this.ownerId(actor);
      if (
        !isAbsolute(filePath) ||
        normalize(filePath) !== filePath ||
        filePath.includes('\0') ||
        (expected && expected.ownerId !== ownerId)
      )
        throw denied();
      const folders = this.folders();
      if (!folders) return null;
      const match = await folders.projectFileRoot(actor, ownerId, filePath, expected?.projectId);
      if (!match) return null;
      const parts = relative(match.root, filePath).split(sep);
      const relativePath = parts.join('/');
      if (
        !allowedCodePath(relativePath) ||
        parts.some(
          (part) =>
            part.startsWith('.') ||
            /[\p{Bidi_Control}\u2028\u2029]/u.test(part) ||
            /^(?:id_dsa|id_ecdsa|secrets?|private[-_]?key|keychains|login data|cookies|host-control|folder-grants|desktop-settings)(?:\.|$)/iu.test(
              part
            ) ||
            /\.(?:app|keychain(?:-db)?|kdbx?|ppk|jks|keystore)$/iu.test(part)
        )
      )
        throw denied();
      const binding = desktopProjectBindingSchema.parse({ ownerId, ...match, relativePath });
      if (expected && !isDeepStrictEqual(binding, expected)) throw denied();
      if ((await realpath(filePath)) !== filePath) throw denied();
      const stat = await lstat(filePath, { bigint: true });
      if (
        !stat.isFile() ||
        stat.nlink !== 1n ||
        !stat.ino ||
        (await this.ownerId(actor)) !== ownerId
      )
        throw denied();
      return binding;
    } catch {
      throw denied();
    }
  }

  /** Only an original file resolved by the trusted host can start a new binding. */
  resolve(actor: ProjectActor, filePath: string): Promise<DesktopProjectBinding | null> {
    return this.check(actor, filePath);
  }

  async validate(
    actor: ProjectActor,
    filePath: string,
    binding: DesktopProjectBinding
  ): Promise<void> {
    if (!(await this.check(actor, filePath, binding))) throw denied();
  }
}
