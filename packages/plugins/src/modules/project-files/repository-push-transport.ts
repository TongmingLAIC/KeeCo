import { repositoryProtocol } from '../../composition/repository-protocols.js';
import { lstat, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  repositoryBranchNameSchema,
  repositorySegmentSchema,
  type RemoteRepositoryView
} from '@keeco/contracts';
import { ProjectError, type ProjectGitIndexPort } from '../sessions/index.js';
import { repositoryPushArguments, type RepositoryPushTransport } from './repository-push.js';
import { runRepositoryGit, type RepositoryGitRuntime } from './repository-git-process-client.js';
import { resolveRepositoryAddress } from './repository-address.js';

export interface NativeRepositoryPushInput {
  repository: RemoteRepositoryView;
  source: ProjectGitIndexPort;
  login: string;
  token: string;
  signal: AbortSignal;
  validate(): Promise<void>;
  /** Trusted host read intent permits archived repositories, without enabling writes. */
  readOnly?: boolean;
}
const unavailable = () =>
  new ProjectError('project_unavailable', '无法核验本地 Git 对象，请检查仓库完整性。');
/** Fixed HTTPS origin and clean private Git configuration. Source configuration,
 * hooks, helpers and URL rewrites never participate in the credentialed process. */
export class NativeRepositoryPushTransport implements RepositoryPushTransport {
  private closed = false;
  private readonly lifetime = new AbortController();
  private active = new Set<Promise<unknown>>();
  private constructor(
    private readonly input: NativeRepositoryPushInput,
    private readonly control: string,
    private readonly remote: string,
    private readonly flags: string[],
    private readonly env: NodeJS.ProcessEnv,
    private readonly runtime?: RepositoryGitRuntime
  ) {}
  static async open(input: NativeRepositoryPushInput, runtime?: RepositoryGitRuntime) {
    await input.validate();
    await input.source.validate();
    input.signal.throwIfAborted();
    // Origins come only from trusted application declarations, never from a stored URL.
    let origin: URL;
    try {
      origin = new URL(repositoryProtocol(input.repository.provider).web);
    } catch {
      throw new ProjectError('project_denied', '仓库提供方不受支持。');
    }
    if (
      origin.protocol !== 'https:' ||
      origin.port ||
      origin.username ||
      origin.password ||
      origin.pathname !== '/'
    )
      throw new ProjectError('project_denied', '仓库提供方地址无效。');
    const host = origin.hostname;
    const owner = repositorySegmentSchema.parse(input.repository.owner);
    const name = repositorySegmentSchema.parse(input.repository.name);
    const remote = `https://${host}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}.git`;
    if (input.repository.cloneUrl !== remote || (input.repository.archived && !input.readOnly))
      throw new ProjectError('project_denied', '仓库地址与提供方不一致，或仓库已归档。');
    if (
      !input.token ||
      [...input.token].some((character) => [0, 10, 13].includes(character.charCodeAt(0))) ||
      !input.login ||
      [...input.login].some((character) => [0, 10, 13, 58].includes(character.charCodeAt(0)))
    )
      throw new ProjectError('project_denied', '仓库连接凭据无效。');
    const address = await resolveRepositoryAddress(host, input.signal);
    input.signal.throwIfAborted();
    const control = runtime
      ? await runtime.temporaryDirectory()
      : await mkdtemp(join(tmpdir(), 'keeco-git-push-'));
    try {
      const config = join(control, 'global-config');
      await writeFile(config, '', { mode: 0o600 });
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: homedir(),
        TMPDIR: process.env.TMPDIR,
        TMP: process.env.TMP,
        TEMP: process.env.TEMP,
        XDG_CONFIG_HOME: control,
        GIT_CONFIG_GLOBAL: config,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GIT_ATTR_NOSYSTEM: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_NO_REPLACE_OBJECTS: '1',
        LC_ALL: 'C',
        LANG: 'C'
      };
      const flags = [
        '--no-replace-objects',
        `--git-dir=${join(control, 'repository.git')}`,
        '-c',
        'protocol.allow=never',
        '-c',
        'protocol.https.allow=always',
        '-c',
        'http.followRedirects=false',
        '-c',
        `http.curloptResolve=${host}:443:${address.includes(':') ? `[${address}]` : address}`,
        '-c',
        'credential.helper=',
        '-c',
        `core.hooksPath=${control}`,
        '-c',
        'core.fsmonitor=false',
        '-c',
        'gc.auto=0',
        '-c',
        'maintenance.auto=false',
        '-c',
        'submodule.recurse=false',
        '-c',
        'http.sslVerify=true',
        '-c',
        'http.proxy=',
        '-c',
        'http.lowSpeedLimit=1',
        '-c',
        'http.lowSpeedTime=60'
      ];
      const instance = new NativeRepositoryPushTransport(
        input,
        control,
        remote,
        flags,
        env,
        runtime
      );
      const supported = await instance.run(['help', '--config'], false);
      if (supported.exitCode !== 0 || !supported.text.includes('http.curloptResolve'))
        throw new ProjectError(
          'project_unavailable',
          '当前 Git 不支持所需网络配置，请更新 Git 后重试。'
        );
      const format = await input.source.run(['rev-parse', '--show-object-format']);
      if (format.exitCode !== 0 || !['sha1', 'sha256'].includes(format.text.trim()))
        throw unavailable();
      await input.source.validate();
      const initialized = await instance.run(
        [
          'init',
          '--bare',
          '--template=',
          `--object-format=${format.text.trim()}`,
          join(control, 'repository.git')
        ],
        false
      );
      if (initialized.exitCode !== 0) throw unavailable();
      return instance;
    } catch (error) {
      await rm(control, { recursive: true, force: true });
      throw error;
    }
  }
  private async run(
    args: string[],
    authenticated = true,
    alternates?: string,
    objectDirectory?: string
  ) {
    if (this.closed) throw new ProjectError('project_unavailable', 'Git 连接已关闭。');
    const signal = AbortSignal.any([this.input.signal, this.lifetime.signal]);
    signal.throwIfAborted();
    await this.input.validate();
    await this.input.source.validate();
    signal.throwIfAborted();
    const env = {
      ...this.env,
      ...(objectDirectory ? { GIT_OBJECT_DIRECTORY: objectDirectory } : {}),
      ...(alternates ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(alternates) } : {}),
      ...(authenticated
        ? {
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: `http.${new URL(this.remote).origin}/.extraHeader`,
            GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`${this.input.login}:${this.input.token}`).toString('base64')}`
          }
        : {})
    };
    const operation = (this.runtime ? this.runtime.run.bind(this.runtime) : runRepositoryGit)({
      args: [...this.flags, ...args],
      cwd: this.control,
      env,
      signal,
      timeoutMs: ['push', 'fetch'].includes(args[0]!) ? 180_000 : 30_000
    });
    this.active.add(operation);
    try {
      return await operation;
    } finally {
      this.active.delete(operation);
    }
  }
  async head(branch: string) {
    repositoryBranchNameSchema.parse(branch);
    const result = await this.run([
      'ls-remote',
      '--exit-code',
      '--refs',
      '--',
      this.remote,
      `refs/heads/${branch}`
    ]);
    await this.input.validate();
    await this.input.source.validate();
    if (result.exitCode === 2 && !result.text.trim()) return null;
    const records = result.text.trim().split('\n');
    const fields = records[0]?.split('\t');
    if (
      result.exitCode !== 0 ||
      records.length !== 1 ||
      fields?.[1] !== `refs/heads/${branch}` ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(fields[0] ?? '')
    )
      throw new ProjectError('project_unavailable', '无法读取远端分支，请检查仓库连接与读取权限。');
    return fields[0]!;
  }
  private async objects() {
    const root = join(this.input.source.commonDir ?? this.input.source.gitDir, 'objects');
    // Git object alternates and symlinks can escape the approved repository.
    // Inspect only metadata, never follow an untrusted alternate or link.
    let count = 0;
    const inspect = async (path: string): Promise<void> => {
      if (++count > 200_000)
        throw new ProjectError('project_unavailable', '仓库对象过多，请先整理对象存储后重试。');
      this.input.signal.throwIfAborted();
      this.lifetime.signal.throwIfAborted();
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) throw unavailable();
      if (stat.isDirectory()) {
        for (const name of await readdir(path)) {
          if (name === 'alternates' || name === 'http-alternates' || name.endsWith('.promisor'))
            throw unavailable();
          await inspect(join(path, name));
        }
      } else if (!stat.isFile()) throw unavailable();
    };
    if ((await realpath(root)) !== root) throw unavailable();
    await inspect(root);
    await this.input.source.validate();
    return root;
  }
  async fetch(branch: string): Promise<string> {
    repositoryBranchNameSchema.parse(branch);
    const objects = await this.objects();
    // Only the object database is shared. All config, FETCH_HEAD and refs are private.
    const result = await this.run(
      [
        'fetch',
        '--no-tags',
        '--no-recurse-submodules',
        '--no-write-fetch-head',
        '--no-auto-maintenance',
        '--',
        this.remote,
        `+refs/heads/${branch}:refs/keeco/fetched`
      ],
      true,
      undefined,
      objects
    );
    if (result.exitCode !== 0)
      throw new ProjectError('project_unavailable', '获取远端分支失败，请检查分支名称和读取权限。');
    await this.objects();
    const head = await this.run(
      ['rev-parse', '--verify', 'refs/keeco/fetched^{commit}'],
      false,
      undefined,
      objects
    );
    if (head.exitCode !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head.text.trim()))
      throw unavailable();
    const history = await this.run(
      ['rev-list', '--objects', '--missing=error', '--quiet', head.text.trim(), '--'],
      false,
      undefined,
      objects
    );
    if (history.exitCode !== 0) throw unavailable();
    return head.text.trim();
  }
  async send(input: Parameters<RepositoryPushTransport['send']>[0]) {
    if (this.input.readOnly || this.input.repository.archived)
      throw new ProjectError('project_denied', '当前连接仅用于读取仓库。');
    const args = repositoryPushArguments(
      input.commit,
      input.branch,
      input.expectedRemote,
      this.remote
    );
    const objects = await this.objects();
    // Recheck ancestry in the isolated Git configuration as well as in review.
    const object = await this.run(['cat-file', '-t', input.commit], false, objects);
    if (object.exitCode !== 0 || object.text.trim() !== 'commit') throw unavailable();
    if (input.expectedRemote) {
      const ancestor = await this.run(
        ['merge-base', '--is-ancestor', input.expectedRemote, input.commit],
        false,
        objects
      );
      if (ancestor.exitCode !== 0)
        throw new ProjectError(
          'project_conflict',
          '远端提交不属于当前分支历史，请先同步并重新审阅。'
        );
    }
    return this.run(args, true, objects);
  }
  async close() {
    this.closed = true;
    this.lifetime.abort();
    await Promise.allSettled([...this.active]);
    await rm(this.control, { recursive: true, force: true });
  }
}
