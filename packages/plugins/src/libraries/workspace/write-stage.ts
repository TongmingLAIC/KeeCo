import { lstatSync, unlinkSync, rmdirSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import type { NativeToolDispatchReference, ProjectFileView } from '@keeco/contracts';
import { ProjectError, type lineChangeStat } from '@keeco/session';
export const conflict = () =>
  new ProjectError('project_file_version_conflict', '文件或写入凭据已变化，请核对项目文件。');

export function stat(path: string) {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return entry ? fileIdentity(entry) : null;
}

export function fileIdentity(entry: BigIntStats) {
  // Require a filesystem with stable file numbers and birth times. Persist as
  // decimal strings: inode numbers and nanosecond times exceed JS safe integers.
  if (!entry.ino || entry.birthtimeNs <= 0n || entry.isSymbolicLink()) throw conflict();
  return {
    identity: [entry.dev, entry.ino, entry.birthtimeNs].join('/'),
    revision: [entry.size, entry.mode, entry.mtimeNs, entry.ctimeNs].join('/'),
    modified: String(entry.mtimeNs),
    links: Number(entry.nlink),
    directory: entry.isDirectory(),
    file: entry.isFile()
  };
}

export interface LocalWriteDispatch {
  native: NativeToolDispatchReference;
  sessionId: string;
  validate(): Promise<void>;
  assertOverwrite(file: ProjectFileView, folderRevision: number, text: string): Promise<void>;
}

export type Evidence = {
  scope: string;
  folderRevision?: number;
  prepared: boolean;
  mode: number;
  parent: string;
  directory: string;
  before: ReturnType<typeof stat>;
  stage: string;
  stageDirectory: string;
  staged: NonNullable<ReturnType<typeof stat>>;
  edit?: { beforeDigest: string; replacements: number; cancelled?: true };
  /** Lines the first execution added and removed; a replay returns the same figure. */
  changes?: ReturnType<typeof lineChangeStat>;
};

/** Reclaim only the exact host-created private stage in its original parent.
 * An unrelated replacement, even one with the same content, belongs to its owner. */
export function discardLocalWriteStage(record: string) {
  const e = JSON.parse(record) as Evidence;
  if (typeof e.directory !== 'string') return;
  if (!/^\.keeco-write-[a-f0-9]{32}$/.test(e.stage) || stat(e.directory)?.identity !== e.parent)
    return;
  const directory = join(e.directory, e.stage);
  if (!e.stageDirectory) {
    const prior = stat(directory);
    if (prior?.identity === e.staged.identity && prior.links === 1 && prior.file)
      unlinkSync(directory);
    return;
  }
  if (stat(directory)?.identity !== e.stageDirectory) return;
  const path = join(directory, 'content');
  const current = stat(path);
  if (current) {
    if (current.identity !== e.staged.identity || current.links !== 1 || !current.file) return;
    unlinkSync(path);
  }
  try {
    rmdirSync(directory);
  } catch (error) {
    // Unknown entries may have been placed there by another local application.
    if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
  }
}
