import { createHash } from 'node:crypto';
import {
  repositoryCompareRequestSchema,
  repositoryCompareFileSchema,
  repositoryComparisonPathSchema,
  type RemoteRepositoryView,
  type RepositoryCompareRequest,
  type RepositoryCompareFileRequest,
  type RepositoryComparison,
  type RepositoryComparisonFile,
  type RepositoryComparisonPatch
} from '@keeco/contracts';
import { ProjectError, type ProjectGitIndexPort } from '@keeco/session';
import { repositoryTrackingRef } from './repository-fetch.js';
const unavailable = () =>
  new ProjectError('project_unavailable', '无法完整读取提交差异，请检查 Git 版本和仓库历史。');
const changed = () =>
  new ProjectError('project_conflict', '本地提交或远端获取结果已变化，请重新获取更新后审阅。');
interface FileRecord extends RepositoryComparisonFile {
  oldObject: string;
  newObject: string;
  oldMode: string;
  newMode: string;
}
const flags = [
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--no-relative',
  '--ignore-submodules=none',
  '--find-renames=50%',
  '-l200'
];
function quotePath(path: string) {
  let encoded = '',
    quoted = false;
  const escaped: Record<string, string> = {
    '\\': '\\\\',
    '"': '\\"',
    '\n': '\\n',
    '\r': '\\r',
    '\t': '\\t',
    '\b': '\\b',
    '\f': '\\f',
    '\v': '\\v',
    '\x07': '\\a'
  };
  for (const character of path) {
    if (escaped[character]) {
      encoded += escaped[character];
      quoted = true;
    } else if (character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) {
      encoded += '\\' + character.charCodeAt(0).toString(8).padStart(3, '0');
      quoted = true;
    } else encoded += character;
  }
  return quoted ? `"${encoded}"` : encoded;
}
function parseFiles(output: string): FileRecord[] {
  const fields = output.split('\0'),
    files: FileRecord[] = [];
  if (fields.pop() !== '' && output) throw unavailable();
  for (let i = 0; i < fields.length;) {
    const header =
      /^:(\d{6}) (\d{6}) ([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) ([AMDRT])(\d*)$/.exec(
        fields[i++]!
      );
    if (!header) throw unavailable();
    const original = fields[i++],
      destination = header[5] === 'R' ? fields[i++] : original;
    if (
      !repositoryComparisonPathSchema.safeParse(original).success ||
      !repositoryComparisonPathSchema.safeParse(destination).success
    )
      throw unavailable();
    const status: RepositoryComparisonFile['status'] =
      header[5] === 'A'
        ? 'added'
        : header[5] === 'D'
          ? 'removed'
          : header[5] === 'R'
            ? 'renamed'
            : header[5] === 'M'
              ? 'modified'
              : 'changed';
    files.push({
      path: destination!,
      previousPath: status === 'renamed' ? original! : null,
      status,
      kind: [header[1], header[2]].includes('160000')
        ? 'submodule'
        : [header[1], header[2]].includes('120000')
          ? 'symlink'
          : 'file',
      oldMode: header[1]!,
      newMode: header[2]!,
      oldObject: header[3]!,
      newObject: header[4]!
    });
  }
  return files;
}
const publicFile = ({
  path,
  previousPath,
  status,
  kind
}: FileRecord): RepositoryComparisonFile => ({ path, previousPath, status, kind });
/** Read immutable trees only; never read a working file to construct a remote patch. */
export class RepositoryComparisonReader {
  constructor(
    private readonly repository: RemoteRepositoryView,
    private readonly source: ProjectGitIndexPort,
    private readonly validate: () => Promise<void>
  ) {}
  private async command(args: string[]) {
    await this.validate();
    await this.source.validate();
    const result = await this.source.run([
      '--no-replace-objects',
      '--literal-pathspecs',
      '-c',
      'core.quotePath=false',
      ...args
    ]);
    await this.validate();
    await this.source.validate();
    return result;
  }
  private async assertHeads(request: RepositoryCompareRequest) {
    if (
      request.expectedRepositoryId !== this.repository.externalId ||
      request.owner !== this.repository.owner ||
      request.repo !== this.repository.name
    )
      throw changed();
    const ref = repositoryTrackingRef(this.repository, request.branch);
    const observed = await this.command(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (observed.exitCode !== 0 || observed.text.trim() !== request.remoteCommit) throw changed();
    const local = await this.command(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    if (
      request.localCommit === null
        ? local.exitCode !== 1
        : local.exitCode !== 0 || local.text.trim() !== request.localCommit
    )
      throw changed();
  }
  private async snapshot(request: RepositoryCompareRequest) {
    await this.assertHeads(request);
    let mode: RepositoryComparison['mode'] = request.localCommit ? 'incoming' : 'initial';
    let baseCommit: string | null = null;
    if (request.localCommit) {
      const bases = await this.command([
        'merge-base',
        '--all',
        request.localCommit,
        request.remoteCommit
      ]);
      if (bases.exitCode === 1) {
        mode = 'unrelated';
        baseCommit = request.localCommit;
      } else if (bases.exitCode !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(bases.text.trim()))
        throw unavailable();
      else baseCommit = bases.text.trim();
    }
    // Git recognizes the canonical empty tree without a filesystem or object write.
    const baseTree =
      baseCommit ??
      createHash(request.remoteCommit.length === 64 ? 'sha256' : 'sha1')
        .update('tree 0\0')
        .digest('hex');
    const raw = await this.command([
      `--attr-source=${request.remoteCommit}`,
      'diff',
      ...flags,
      '--raw',
      '-z',
      '--no-abbrev',
      baseTree,
      request.remoteCommit,
      '--'
    ]);
    if (raw.exitCode !== 0) throw unavailable();
    const files = parseFiles(raw.text);
    const revision = createHash('sha256')
      .update(
        JSON.stringify([
          this.source.identity,
          this.repository.provider,
          this.repository.externalId,
          request,
          baseTree,
          raw.text
        ])
      )
      .digest('hex');
    await this.assertHeads(request);
    return {
      baseTree,
      files,
      view: {
        revision,
        localCommit: request.localCommit,
        remoteCommit: request.remoteCommit,
        baseCommit,
        mode,
        files: files.slice(0, 500).map(publicFile),
        truncated: files.length > 500
      } satisfies RepositoryComparison
    };
  }
  async compare(raw: RepositoryCompareRequest) {
    return (await this.snapshot(repositoryCompareRequestSchema.parse(raw))).view;
  }
  async patch(raw: RepositoryCompareFileRequest): Promise<RepositoryComparisonPatch> {
    const { path, expectedRevision, ...request } = repositoryCompareFileSchema.parse(raw);
    const snapshot = await this.snapshot(request);
    if (snapshot.view.revision !== expectedRevision) throw changed();
    const file = snapshot.files.slice(0, 500).find((file) => file.path === path);
    if (!file) throw new ProjectError('project_denied', '文件不在当前审阅范围内。');
    let size = 0;
    for (const [object, mode] of [
      [file.oldObject, file.oldMode],
      [file.newObject, file.newMode]
    ]) {
      if (mode === '160000' || /^0+$/.test(object!)) continue;
      const length = await this.command(['cat-file', '-s', object!]);
      if (length.exitCode !== 0 || !/^\d+$/.test(length.text.trim())) throw unavailable();
      size += Number(length.text.trim());
    }
    await this.assertHeads(request);
    if (size > 512 * 1024)
      return {
        revision: expectedRevision,
        file: publicFile(file),
        patch: null,
        unavailableReason: '文件两端内容合计超过 512 KiB，请使用 Git 查看完整差异。'
      };
    const result = await this.command([
      `--attr-source=${request.remoteCommit}`,
      'diff',
      ...flags,
      '--submodule=short',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--unified=3',
      snapshot.baseTree,
      request.remoteCommit,
      '--',
      ...(file.previousPath ? [file.previousPath] : []),
      file.path
    ]);
    if (result.exitCode !== 0) throw unavailable();
    await this.assertHeads(request);
    const header = `diff --git ${quotePath('a/' + (file.previousPath ?? file.path))} ${quotePath('b/' + file.path)}`;
    const sections = result.text
      .split(/(?=^diff --git )/m)
      .filter((section) => section.split('\n')[0] === header);
    if (sections.length !== 1) throw unavailable();
    return {
      revision: expectedRevision,
      file: publicFile(file),
      patch: sections[0]!,
      unavailableReason: null
    };
  }
}
