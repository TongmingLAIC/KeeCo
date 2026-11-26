import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { readProjectFile } from '@keeco/plugins/projects/client/projectApi';
import type { ProjectFileRead, ProjectFileView } from '@keeco/contracts';

function isValidNextOffset(
  currentOffset: number,
  chunkLength: number,
  nextOffset: number | null,
  totalCharacters: number
): boolean {
  if (nextOffset === null) return true;
  return (
    chunkLength > 0 && nextOffset === currentOffset + chunkLength && nextOffset < totalCharacters
  );
}

/** Full-file saves are allowed only after every page has been read at one version. */
export function readProjectFileContent(projectId: string, path: string): Promise<ProjectFileRead>;
export function readProjectFileContent(
  projectId: string,
  path: string,
  baseline: ProjectFileView
): Promise<ProjectFileRead | null>;
export async function readProjectFileContent(
  projectId: string,
  path: string,
  baseline?: ProjectFileView
): Promise<ProjectFileRead | null> {
  const first = await readProjectFile(projectId, path);
  // Poll only the first page of an unchanged file; do not reread large files in full.
  if (baseline && first.file.version === baseline.version && first.file.digest === baseline.digest)
    return null;
  if (first.formatClass === 'binary') return first;
  let text = first.text;
  let offset = first.nextOffset;
  if (first.offset !== 0 || !isValidNextOffset(0, text.length, offset, first.totalCharacters))
    throw new Error(interfaceCopy('文件分页无效，未启用编辑。'));
  while (offset !== null) {
    const page = await readProjectFile(projectId, path, offset, first.file.version);
    if (
      page.formatClass !== 'text' ||
      page.file.version !== first.file.version ||
      page.file.digest !== first.file.digest ||
      page.totalCharacters !== first.totalCharacters ||
      page.offset !== offset
    )
      throw new Error(interfaceCopy('文件在读取期间发生变化，请重新打开。'));
    if (!isValidNextOffset(offset, page.text.length, page.nextOffset, first.totalCharacters))
      throw new Error(interfaceCopy('文件分页无效，未启用编辑。'));
    text += page.text;
    offset = page.nextOffset;
  }
  if (text.length !== first.totalCharacters)
    throw new Error(interfaceCopy('文件尚未读取完整，未启用编辑。'));
  return { ...first, text, nextOffset: null };
}
