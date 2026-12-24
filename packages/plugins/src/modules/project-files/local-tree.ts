import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { dirname, sep } from 'node:path';
import type { ProjectFileMoveResult, ProjectFileNodeObservation } from '@keeco/contracts';
import { ProjectEffectUnconfirmedError } from '@keeco/session/portable';
import { validateProjectTreeTransfer, type ProjectTreeTransfer } from '@keeco/session';
import { ProjectError } from '@keeco/session';

export interface LocalTreeAccess {
  path: string;
  validate(): Promise<void>;
}
interface Node {
  path: string;
  kind: 'file' | 'directory';
  dev: number;
  ino: number;
  mtime: number;
  mode: number;
  digest: string;
}
interface TreePort {
  path(access: LocalTreeAccess, path: string, createParents?: boolean): Promise<string>;
  allowed(path: string): boolean;
  bytes(access: LocalTreeAccess, path: string): Promise<{ bytes: Buffer } | null>;
  moving(nodes: Node[], destination: string): Promise<void>;
  copying(nodes: Pick<Node, 'path' | 'kind'>[], destination: string): Promise<void>;
  removed(nodes: Node[]): Promise<void>;
}
const contains = (root: string, path: string) => root === path || path.startsWith(`${root}/`);
const conflict = () =>
  new ProjectError('project_file_version_conflict', '文件或文件夹已变化，请刷新后重试。');
const occupied = () => new ProjectError('project_file_exists', '目标位置已存在同名文件或文件夹。');
const notFound = () => new ProjectError('project_file_not_found', '文件或文件夹不存在。');
const absent = (reason: unknown) => (reason as NodeJS.ErrnoException).code === 'ENOENT';

/** Filesystem operations run under the same per-project coordinator as editor writes. */
export class LocalCodeTree {
  /** True once an operation has changed the filesystem, so a later failure is not a clean refusal. */
  applied = false;
  constructor(
    private readonly access: LocalTreeAccess,
    private readonly port: TreePort
  ) {}
  private async capture(path: string) {
    const nodes: Node[] = [];
    let bytes = 0;
    const walk = async (path: string): Promise<void> => {
      if (nodes.length >= 10_000)
        throw new ProjectError('project_file_quota', '此文件夹过大，请选择更具体的目录。');
      if (!this.port.allowed(path))
        throw new ProjectError(
          'project_file_invalid_path',
          '文件夹包含受保护的路径，请在系统文件管理器中操作。'
        );
      const absolute = await this.port.path(this.access, path);
      const stat = await lstat(absolute).catch((reason) => {
        if (absent(reason)) throw notFound();
        throw reason;
      });
      if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)))
        throw new ProjectError(
          'project_file_invalid_path',
          '不支持操作符号链接、硬链接或特殊文件。'
        );
      const node: Node = {
        path,
        kind: stat.isDirectory() ? 'directory' : 'file',
        dev: stat.dev,
        ino: stat.ino,
        mtime: stat.mtimeMs,
        mode: stat.mode & 0o777,
        digest: ''
      };
      nodes.push(node);
      if (node.kind === 'directory') {
        for (const name of (await readdir(absolute)).sort()) await walk(`${path}/${name}`);
        const after = await lstat(absolute);
        if (after.dev !== stat.dev || after.ino !== stat.ino || after.mtimeMs !== stat.mtimeMs)
          throw conflict();
      } else {
        const content = await this.port.bytes(this.access, path);
        if (!content) throw conflict();
        bytes += content.bytes.length;
        if (bytes > 32 * 1024 * 1024)
          throw new ProjectError('project_file_quota', '此文件夹超过 32 MiB 操作检查上限。');
        node.digest = createHash('sha256').update(content.bytes).digest('hex');
      }
    };
    await walk(path);
    await this.access.validate();
    const observation: ProjectFileNodeObservation = {
      path,
      kind: nodes[0]!.kind,
      revision: createHash('sha256').update(JSON.stringify(nodes)).digest('hex')
    };
    return { nodes, observation };
  }
  async observe(path: string) {
    return (await this.capture(path)).observation;
  }
  private async requireRevision(path: string, expected: string) {
    const captured = await this.capture(path);
    if (captured.observation.revision !== expected) throw conflict();
    return captured;
  }
  private async requireAbsent(path: string) {
    try {
      await lstat(path);
    } catch (reason) {
      if (absent(reason)) return;
      throw reason;
    }
    throw occupied();
  }
  async createDirectory(input: { path: string }) {
    const absolute = await this.port.path(this.access, input.path, true);
    await this.access.validate();
    try {
      await mkdir(absolute);
    } catch (reason) {
      if ((reason as NodeJS.ErrnoException).code === 'EEXIST') throw occupied();
      throw reason;
    }
    this.applied = true;
    return this.observe(input.path);
  }
  async move(input: {
    path: string;
    destination: string;
    expectedRevision: string;
  }): Promise<ProjectFileMoveResult> {
    const captured = await this.requireRevision(input.path, input.expectedRevision);
    const result = {
      source: input.path,
      destination: input.destination,
      kind: captured.observation.kind
    };
    if (input.path === input.destination) return result;
    if (contains(input.path, input.destination))
      throw new ProjectError('project_file_invalid_path', '不能将文件夹移动到自身内部。');
    for (const node of captured.nodes)
      if (!this.port.allowed(input.destination + node.path.slice(input.path.length)))
        throw new ProjectError('project_file_invalid_path', '目标路径无效或超过目录深度上限。');
    const source = await this.port.path(this.access, input.path);
    const target = await this.port.path(this.access, input.destination);
    await this.requireAbsent(target);
    const parent = await lstat(dirname(target));
    await this.port.moving(captured.nodes, input.destination);
    await this.requireRevision(input.path, input.expectedRevision);
    await this.port.path(this.access, input.destination);
    const latestParent = await lstat(dirname(target));
    if (latestParent.dev !== parent.dev || latestParent.ino !== parent.ino) throw conflict();
    await this.requireAbsent(target);
    await this.access.validate();
    await rename(source, target);
    this.applied = true;
    return result;
  }
  async remove(input: { path: string; expectedRevision: string }) {
    const captured = await this.requireRevision(input.path, input.expectedRevision);
    // Recheck each member and remove directories non-recursively. A newly added
    // child makes rmdir fail instead of silently deleting unobserved contents.
    for (const node of [...captured.nodes].reverse()) {
      const absolute = await this.port.path(this.access, node.path);
      const current = await lstat(absolute);
      if (current.dev !== node.dev || current.ino !== node.ino) throw conflict();
      if (node.kind === 'file') {
        const content = await this.port.bytes(this.access, node.path);
        if (!content || createHash('sha256').update(content.bytes).digest('hex') !== node.digest)
          throw conflict();
      }
      await this.access.validate();
      if (node.kind === 'directory') {
        await rmdir(absolute);
      } else await rm(absolute);
      this.applied = true;
      await this.port.removed([node]);
    }
    const files = captured.nodes.filter((node) => node.kind === 'file').map((node) => node.path);
    return {
      path: input.path,
      kind: captured.observation.kind,
      // The finish check reads which source a removed directory held. Too long a list is left
      // out, and the removal then counts as unattributed.
      ...(captured.observation.kind === 'directory' && files.length <= 64 ? { files } : {})
    };
  }
  async exportTree(input: {
    path: string;
    expectedRevision: string;
  }): Promise<ProjectTreeTransfer> {
    const captured = await this.requireRevision(input.path, input.expectedRevision);
    const nodes: ProjectTreeTransfer['nodes'] = [];
    for (const node of captured.nodes) {
      const content =
        node.kind === 'file' ? await this.port.bytes(this.access, node.path) : undefined;
      if (
        node.kind === 'file' &&
        (!content || createHash('sha256').update(content.bytes).digest('hex') !== node.digest)
      )
        throw conflict();
      nodes.push({
        path: node.path,
        kind: node.kind,
        mode: node.mode,
        ...(content ? { content: content.bytes } : {})
      });
    }
    await this.requireRevision(input.path, input.expectedRevision);
    return {
      source: input.path,
      sourceLocation: await this.port.path(this.access, input.path),
      nodes
    };
  }
  async copy(input: { path: string; destination: string; expectedRevision: string }) {
    if (input.path === input.destination) throw occupied();
    if (contains(input.path, input.destination))
      throw new ProjectError('project_file_invalid_path', '不能将文件夹复制到自身内部。');
    const snapshot = await this.exportTree(input);
    return this.importTree(snapshot, input.destination, async () => {
      await this.requireRevision(input.path, input.expectedRevision);
    });
  }
  async importTree(
    snapshot: ProjectTreeTransfer,
    destination: string,
    validateSource = async () => {}
  ) {
    validateProjectTreeTransfer(snapshot, destination);
    const input = { path: snapshot.source, destination };
    const captured = {
      nodes: snapshot.nodes.map((node) => ({
        ...node,
        digest: node.content ? createHash('sha256').update(node.content).digest('hex') : ''
      })),
      observation: { kind: snapshot.nodes[0]!.kind }
    };
    const contents = new Map(
      snapshot.nodes
        .filter((node) => node.kind === 'file')
        .map((node) => [node.path, node.content!])
    );
    for (const node of snapshot.nodes)
      if (!this.port.allowed(destination + node.path.slice(snapshot.source.length)))
        throw new ProjectError('project_file_invalid_path', '目标路径无效或超过目录深度上限。');
    const target = await this.port.path(this.access, input.destination);
    await this.requireAbsent(target);
    if (
      snapshot.sourceLocation &&
      (target === snapshot.sourceLocation || target.startsWith(snapshot.sourceLocation + sep))
    )
      throw new ProjectError('project_file_invalid_path', '目标位置在源文件夹内部，不能复制。');
    const parent = await lstat(dirname(target));
    await this.port.copying(captured.nodes, input.destination);
    await validateSource();
    const directories = new Map<string, { dev: number; ino: number }>([[dirname(target), parent]]);
    let started = false;
    try {
      for (const node of captured.nodes) {
        const path = input.destination + node.path.slice(input.path.length);
        const absolute = await this.port.path(this.access, path);
        const expectedParent = directories.get(dirname(absolute));
        const currentParent = await lstat(dirname(absolute));
        if (
          !expectedParent ||
          currentParent.dev !== expectedParent.dev ||
          currentParent.ino !== expectedParent.ino
        )
          throw conflict();
        await this.access.validate();
        if (node.kind === 'directory') {
          await mkdir(absolute);
          started = true;
          this.applied = true;
          directories.set(absolute, await lstat(absolute));
        } else {
          // Exclusive creation never replaces an existing destination. The open
          // handle owns writes even if another process later replaces the path.
          const handle = await open(absolute, 'wx', node.mode);
          started = true;
          this.applied = true;
          try {
            await handle.writeFile(contents.get(node.path)!);
            await handle.chmod(node.mode);
            await handle.sync();
            await this.port.path(this.access, path);
            const current = await lstat(absolute),
              written = await handle.stat();
            if (current.dev !== written.dev || current.ino !== written.ino || current.nlink !== 1)
              throw conflict();
          } finally {
            await handle.close();
          }
        }
      }
      const copied = await this.capture(input.destination);
      if (
        JSON.stringify(
          copied.nodes
            .map((node) => [
              node.path,
              node.kind,
              node.digest,
              node.kind === 'file' ? node.mode : null
            ])
            .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
        ) !==
        JSON.stringify(
          captured.nodes
            .map((node) => [
              input.destination + node.path.slice(input.path.length),
              node.kind,
              node.digest,
              node.kind === 'file' ? node.mode : null
            ])
            .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
        )
      )
        throw conflict();
      await this.access.validate();
    } catch (reason) {
      // Do not recursively erase a destination that another process may have
      // edited during copying. The caller must inspect any retained partial tree.
      if (started)
        throw new ProjectEffectUnconfirmedError(
          'project_conflict',
          '复制未完成，目标位置中已创建的内容已保留；请检查后再操作。原文件未被移动或删除。'
        );
      throw reason;
    }
    return { source: input.path, destination: input.destination, kind: captured.observation.kind };
  }
}
