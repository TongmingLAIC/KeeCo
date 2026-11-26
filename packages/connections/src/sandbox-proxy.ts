import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import type { Plugin } from '@keeco/cordis';
import type { HostRequirements, OperationManifest } from '@keeco/contracts';
import type { ConnectorDefinition, ConnectorExec } from './registry.js';
import { ConnectorRegistryError } from './registry.js';

/**
 * `@keeco/connections/sandbox-proxy`（2026-10-30 身份、设备与连接器的
 * 插件设计 §10 不可信连接器代理；代次作用域，`optional`）。
 *
 * 第三方连接器只能提交清单和操作实现；本代理代为向 `connections`
 * 注册清单中的操作，每次调用照常经授权、范围检查、审批和出站网关。
 * 操作实现在沙箱子进程中执行：
 *
 * - 子进程环境被擦净（无凭据、无工作区事实）。macOS 上套
 *   **deny-default** 的 sandbox-exec 档案（2026-10-30 监督整改：原
 *   `(allow default)` 档案任意宿主文件可读，违反“第三方看不到秘密”）。
 *   档案只保留逐项实测启动必需的原语（仅 `sysctl-read`；mach/信号/
 *   ipc/iokit/system 全不放行），内容读取只开放系统最小面
 *   （`/usr/lib`、`/System`、`/dev`、根目录单点）、宿主许可的代码根、
 *   本次调用的隔离临时写目录和命令**单文件**；`file-read-metadata`
 *   全局放行（只能 stat，读不到内容）；网络、process-fork 全拒，
 *   process-exec 仅显式命令。其他平台一律拒绝执行（§10“沙箱目前只有
 *   macOS 实现”），注册保留、调用拒绝。
 * - 代码根是**受信安装宿主给出的许可事实**（`SandboxHostGrant`），不是
 *   清单字段：不可信清单自报 `cwd=HOME/.ssh` 之类拿不到任何读取权，
 *   逃逸路径（`..`）与符号链接越界（realpath 后不在代码根内）注册即
 *   拒绝；宿主未提供许可时同样 fail closed。
 * - 子进程看不到令牌：外部请求只能经协议里的 `fetch` 请求回合，由
 *   父进程用出站网关签发的受限 fetch 代发（来源白名单在网关侧）。
 *   调用终止（result/error/退出/超时/取消）即中止该调用在途的代理
 *   请求，终止后的后续 fetch 行一律忽略。
 * - 每次调用有超时；取消与超时都 SIGKILL 子进程并等真正退出后再清理
 *   隔离临时写目录；档案拒绝 process-fork，子进程无法留下后代逃过
 *   清理。
 *
 * 线协议（stdin/stdout，按行 JSON）：
 * 父→子 `{kind:'invoke',operationId,input}`、`{kind:'fetch-result',id,status?,body?,error?}`；
 * 子→父 `{kind:'fetch',id,url,method?,headers?,body?}`、`{kind:'result',output}`
 * 或 `{kind:'error',message}`。
 */

/** 第三方连接器清单（不可信输入）：声明即全部能力，运行期不能再扩大。 */
export interface SandboxConnectorManifest {
  readonly id: string;
  readonly provider: string;
  readonly version: string;
  /** 操作清单（OperationManifest 词表）；resourceType 必须逐操作声明。 */
  readonly operations: readonly OperationManifest[];
  /**
   * 操作实现入口：可执行命令与参数。必须是规范化绝对路径（无 `..`、
   * 无尾部斜杠）；命令要么位于宿主许可的代码根内，要么是宿主显式列出
   * 的受信可执行文件。不经 shell 拼接，metacharacter 无特殊含义。
   */
  readonly command: string;
  readonly args?: readonly string[];
  /** cwd 必须位于宿主许可的代码根内（realpath 后含代码根前缀）。 */
  readonly cwd?: string;
  /** 连接器进程级超时（缺省 30s，钳制到 [1s, 120s]）。 */
  readonly timeoutMs?: number;
  readonly hostRequirements?: HostRequirements;
}

/**
 * 受信安装宿主对第三方连接器的许可事实。**不是清单字段**：由安装连接
 * 器的宿主代码显式给出，未经许可注册即失败（fail closed）。
 */
export interface SandboxHostGrant {
  /** 连接器代码根：清单的 cwd、代码根内的命令与文件读取都以它为界。 */
  readonly codeRoots: readonly string[];
  /**
   * 代码根之外的受信可执行文件（如宿主选定的解释器）。只允许文件本身
   * 被执行和读取，不授予其所在目录任何额外读取权。
   */
  readonly executables?: readonly string[];
}

export type SandboxProxyErrorCode =
  'sandbox_unsupported_platform' | 'sandbox_manifest_invalid' | 'sandbox_invocation_failed';

export class SandboxConnectorError extends Error {
  constructor(
    readonly code: SandboxProxyErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'SandboxConnectorError';
  }
}

function failInvalid(detail: string): never {
  throw new ConnectorRegistryError('connector_registry_invalid', detail);
}

/** 规范化绝对路径：以 `/` 开头、无 `..`/`.` 段、无重复斜杠与尾部斜杠。 */
function isCleanAbsolutePath(value: string): boolean {
  if (value === '/') return true;
  if (!value.startsWith('/') || value.includes('\0')) return false;
  if (value !== '/' && (value.endsWith('/') || value.includes('//'))) return false;
  return value
    .slice(1)
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function realpathOrThrow(value: string, field: string): string {
  try {
    return realpathSync(value);
  } catch (error) {
    failInvalid(
      `${field} 无法解析真实路径：${value}（${error instanceof Error ? error.message : 'error'}）`
    );
  }
}

function canonicalDirectory(value: string, field: string): string {
  if (!isCleanAbsolutePath(value)) failInvalid(`${field} 必须是规范化绝对路径：${value}`);
  const resolved = realpathOrThrow(value, field);
  if (!statSync(resolved).isDirectory()) failInvalid(`${field} 不是目录：${value}`);
  return resolved;
}

function canonicalExecutable(value: string, field: string): string {
  if (!isCleanAbsolutePath(value)) failInvalid(`${field} 必须是规范化绝对路径：${value}`);
  const resolved = realpathOrThrow(value, field);
  if (!statSync(resolved).isFile()) failInvalid(`${field} 不是普通文件：${value}`);
  try {
    accessSync(resolved, constants.X_OK);
  } catch {
    failInvalid(`${field} 不可执行：${value}`);
  }
  return resolved;
}

/** target 是否位于 root 内（含 root 本身）；比较在规范化真实路径上进行。 */
function isWithin(target: string, root: string): boolean {
  return target === root || target.startsWith(`${root}/`);
}

/**
 * Node 24 在 macOS 上启动所需的最小系统读取面。2026-10-30 在
 * macOS 26.4（arm64）逐项实测：`/System` 必需（缺失时 node 报
 * OpenSSL configuration error）；`/usr/lib` 保留作 dylib 兜底
 * （共享缓存命中时不读盘，冷缓存机器上仍需）；`/dev` 为设备节点。
 * 整个 `/usr`（含 /usr/bin）、`/bin`、`/private/etc`、`/private/var/db`
 * 已实测移除且不影响启动。绝不包含用户 HOME、/private/tmp 或工作区。
 */
function macosSystemReadRoots(): string[] {
  const roots: string[] = [];
  for (const candidate of ['/usr/lib', '/System', '/dev']) {
    if (!existsSync(candidate)) continue;
    roots.push(realpathOrThrow(candidate, `系统读取根 ${candidate}`));
  }
  return roots;
}

/**
 * macOS Seatbelt 档案：deny-default，逐项只保留实测启动必需的原语
 * （2026-10-30 macOS 26.4/arm64 + Node 24.18 矩阵验证）：
 * - `(allow sysctl-read)` 必需——缺失时 node 在 LowLevelAlloc 崩溃；
 * - `mach-lookup`/`process-info*`/`file-map-executable`/`signal`/
 *   `ipc*`/`iokit*`/`system*` 逐项实测可去，全部不放行（不给不可信
 *   连接器任何 mach 服务、信号与 IOKit 面）；
 * - `(literal "/")` 根目录 file-read-data 是 dyld 解析绝对路径所必需，
 *   缺失时 exec 阶段 SIGABRT（agent-runtime 同款裁决）；
 * - 内容读取 = 代码根/系统最小面/本次临时写根（subpath）+ 命令单文件
 *   （literal CMD）——绝不授权命令所在目录或全量 `file-read*`。
 * 读取根与写根经 sandbox-exec `-D` 参数注入：路径是数据，不进档案
 * 文本。绝不回退 `(allow default)`。
 */
function connectorSeatbeltProfile(readRootCount: number): string {
  const readRules = Array.from(
    { length: readRootCount },
    (_, index) => `(subpath (param "R${index}"))`
  ).join('\n');
  return `(version 1)
(deny default)
(allow sysctl-read)
(deny process-fork)
(deny process-exec)
(allow process-exec (literal (param "CMD")))
(allow file-read-metadata)
(allow file-read*
  (literal "/")
  ${readRules}
  (literal (param "CMD")))
(allow file-write*
  (literal "/dev/null")
  (subpath (param "W0")))
(deny network*)
`;
}

/** 注册期裁定完成的布局：清单路径已按宿主许可归一到真实路径。 */
interface ResolvedSandboxLayout {
  readonly command: string;
  readonly cwd: string;
  readonly codeRoots: readonly string[];
}

/**
 * 清单是不可信输入：命令与 cwd 只在宿主许可的代码根内获得能力；命令
 * 在代码根之外时必须是宿主显式列出的受信可执行文件。逃逸路径（`..`）
 * 与符号链接越界（realpath 解到代码根外）都在这里拒绝。
 */
function resolveSandboxLayout(
  manifest: SandboxConnectorManifest,
  grant: SandboxHostGrant | undefined
): ResolvedSandboxLayout {
  if (!grant || !grant.codeRoots.length)
    failInvalid(
      'sandbox connector 需要宿主许可（SandboxHostGrant.codeRoots）才能注册；未提供即拒绝'
    );
  const codeRoots = grant.codeRoots.map((root) => canonicalDirectory(root, '宿主许可代码根'));
  if (codeRoots.includes('/')) failInvalid('宿主许可代码根不得是 /');
  const command = canonicalExecutable(manifest.command, '第三方连接器 command');
  if (!codeRoots.some((root) => isWithin(command, root))) {
    const trusted = (grant.executables ?? []).map((entry) =>
      canonicalExecutable(entry, '宿主许可可执行文件')
    );
    if (!trusted.includes(command))
      failInvalid('第三方连接器 command 不在宿主许可的代码根或受信可执行文件内');
  }
  if (manifest.cwd !== undefined) {
    const cwd = canonicalDirectory(manifest.cwd, '第三方连接器 cwd');
    if (!codeRoots.some((root) => isWithin(cwd, root)))
      failInvalid('第三方连接器 cwd 必须位于宿主许可的代码根内');
    return { command, cwd, codeRoots };
  }
  const fallback = dirname(command);
  if (!codeRoots.some((root) => isWithin(fallback, root)))
    failInvalid('command 位于代码根之外时，清单必须显式声明代码根内的 cwd');
  return { command, cwd: fallback, codeRoots };
}

async function runSandboxedOperation(
  layout: ResolvedSandboxLayout,
  manifestArgs: readonly string[] | undefined,
  operationId: string,
  input: unknown,
  exec: ConnectorExec,
  timeoutMs: number
): Promise<unknown> {
  if (process.platform !== 'darwin')
    throw new SandboxConnectorError(
      'sandbox_unsupported_platform',
      '沙箱目前只有 macOS 实现，此平台拒绝执行第三方连接器'
    );
  // 已取消的调用不创建临时目录、不 spawn，立刻拒绝。
  if (exec.signal.aborted)
    throw new SandboxConnectorError('sandbox_invocation_failed', '调用在沙箱启动前已被取消');
  // 本次调用的隔离临时写目录：唯一可写根，不开放共享 /private/tmp、
  // 不开放用户目录；调用结束即删除。Seatbelt 匹配规范化 vnode 路径，
  // mkdtemp 的 /var 拼写必须先 realpath 成 /private/var（否则写根失效）。
  const tempWriteRoot = realpathSync(await mkdtemp(join(tmpdir(), 'keeco-connector-sandbox-')));
  // mkdtemp 是异步边界，取消可能发生在等待目录创建期间。
  if (exec.signal.aborted) {
    await rm(tempWriteRoot, { recursive: true, force: true });
    throw new SandboxConnectorError('sandbox_invocation_failed', '调用在沙箱启动前已被取消');
  }
  // 读取根不含命令所在目录：解释器（受信可执行文件）只按 CMD 单文件
  // 授权读取，相邻文件一律不可见。
  const readRoots = [
    ...new Set([...layout.codeRoots, ...macosSystemReadRoots(), tempWriteRoot])
  ].filter((path) => path !== '/');
  const argv = [
    '/usr/bin/sandbox-exec',
    '-D',
    `CMD=${layout.command}`,
    ...readRoots.flatMap((root, index) => ['-D', `R${index}=${root}`]),
    '-D',
    `W0=${tempWriteRoot}`,
    '-p',
    connectorSeatbeltProfile(readRoots.length),
    layout.command,
    ...(manifestArgs ?? [])
  ];
  // 该调用的代理 fetch 取消器：result/error/退出/超时/取消任一终止即
  // 中止在途出站请求；AbortSignal 传入 AuthorizedFetch，是否可中断由
  // 网关实现决定（代理侧契约）。
  const invocationFetch = new AbortController();
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd: layout.cwd,
    // 环境擦净：只保留最小 PATH/LANG 与指向隔离临时写目录的 TMPDIR；
    // 凭据与宿主事实一概不进子进程。
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TMPDIR: tempWriteRoot },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let settled = false;
  let succeeded = false;
  let stderr = '';
  const kill = () => {
    invocationFetch.abort();
    // SIGKILL 不可被捕获；profile 拒绝 process-fork，不存在存活后代。
    if (!child.killed) child.kill('SIGKILL');
  };
  // 等子进程真正 close（流排空、句柄回收）再清理资源；spawn 失败时
  // 只有 'error' 没有 'close'，两者都视为结束。
  const closed = new Promise<void>((resolve) => {
    child.on('close', () => resolve());
    child.on('error', () => resolve());
  });
  // 子进程被杀后仍在途的 stdin 写入会 EPIPE：经 writeLine 回调或此处
  // 吸收，绝不变成未处理 error。
  child.stdin.on('error', () => undefined);
  const timeout = setTimeout(kill, timeoutMs);
  exec.signal.addEventListener('abort', kill, { once: true });
  const writeLine = (line: Line) =>
    new Promise<void>((resolve, reject) => {
      child.stdin.write(`${JSON.stringify(line)}\n`, (error) =>
        error ? reject(error) : resolve()
      );
    });
  try {
    const output = await new Promise<unknown>((resolve, reject) => {
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      let buffer = '';
      const finish = (run: () => void) => {
        if (settled) return;
        settled = true;
        run();
      };
      child.stdout.on('data', (chunk: string) => {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const text = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (!text.trim() || settled || invocationFetch.signal.aborted) continue;
          let line: Line;
          try {
            const parsed: unknown = JSON.parse(text);
            if (
              typeof parsed !== 'object' ||
              parsed === null ||
              !('kind' in parsed) ||
              typeof parsed.kind !== 'string'
            )
              throw new Error('invalid protocol record');
            line = parsed as Line;
          } catch {
            finish(() =>
              reject(
                new SandboxConnectorError(
                  'sandbox_invocation_failed',
                  '第三方连接器输出了无法解析的行'
                )
              )
            );
            kill();
            return;
          }
          // 终止后的后续行一律忽略：result 之后子进程仍可能补发 fetch
          // 行，不得再代发任何请求。
          if (settled) continue;
          if (line.kind === 'fetch') {
            // 唯一的外部通道：父进程用出站网关的受限 fetch 代发。
            void (async () => {
              try {
                const response = await exec.fetch(String(line.url), {
                  ...(typeof line.method === 'string' ? { method: line.method } : {}),
                  ...(isHeaders(line.headers) ? { headers: line.headers } : {}),
                  ...(typeof line.body === 'string' ? { body: line.body } : {}),
                  signal: invocationFetch.signal
                });
                const body = await response.text();
                await writeLine({
                  kind: 'fetch-result',
                  id: line.id,
                  status: response.status,
                  body
                });
              } catch (error) {
                await writeLine({
                  kind: 'fetch-result',
                  id: line.id,
                  error: error instanceof Error ? error.message : '外部请求失败'
                }).catch(() => undefined);
              }
            })();
            continue;
          }
          if (line.kind === 'result') {
            finish(() => resolve(line.output));
            kill();
            continue;
          }
          if (line.kind === 'error') {
            finish(() =>
              reject(
                new SandboxConnectorError(
                  'sandbox_invocation_failed',
                  typeof line.message === 'string' ? line.message : '第三方连接器执行失败'
                )
              )
            );
            kill();
            continue;
          }
          finish(() =>
            reject(
              new SandboxConnectorError(
                'sandbox_invocation_failed',
                `第三方连接器发出了未知协议行（${line.kind}）`
              )
            )
          );
          kill();
        }
      });
      child.stderr.on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-8192);
      });
      child.on('error', (error) => {
        finish(() => reject(new SandboxConnectorError('sandbox_invocation_failed', error.message)));
      });
      child.on('close', (code) => {
        if (!settled)
          finish(() =>
            reject(
              new SandboxConnectorError(
                'sandbox_invocation_failed',
                `第三方连接器进程退出码 ${code ?? 'signal'}${stderr ? `：${stderr.slice(0, 400)}` : ''}`
              )
            )
          );
      });
      void writeLine({ kind: 'invoke', operationId, input }).catch((error) => {
        finish(() =>
          reject(
            new SandboxConnectorError(
              'sandbox_invocation_failed',
              error instanceof Error ? error.message : '无法写入子进程'
            )
          )
        );
        kill();
      });
    });
    succeeded = true;
    return output;
  } finally {
    clearTimeout(timeout);
    exec.signal.removeEventListener('abort', kill);
    kill();
    // 先等子进程真正退出再删专属临时目录，避免删到在用文件。
    await closed;
    if (succeeded) {
      // 成功路径清理失败如实上抛，不用吞异常假装成功。
      await rm(tempWriteRoot, { recursive: true, force: true });
    } else {
      // 失败路径尽力清理；原始失败已如实传播，不被次级清理错误掩盖。
      await rm(tempWriteRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

interface Line {
  kind: string;
  [key: string]: unknown;
}

function isHeaders(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null) return false;
  return Object.values(value).every((entry) => typeof entry === 'string');
}

/**
 * 从清单构造连接器定义。`grant` 是受信宿主给出的许可事实：不提供即
 * 拒绝注册（fail closed），不存在“无许可的第三方连接器”。
 */
export function sandboxConnectorOf(
  manifest: SandboxConnectorManifest,
  grant?: SandboxHostGrant
): ConnectorDefinition {
  if (!manifest.id || !manifest.provider || !manifest.command)
    throw new ConnectorRegistryError(
      'connector_registry_invalid',
      'sandbox manifest must declare id, provider and command'
    );
  if (!manifest.operations.length)
    throw new ConnectorRegistryError(
      'connector_registry_invalid',
      `sandbox connector "${manifest.id}" must declare at least one operation`
    );
  // 清单即全部能力：注册时完成宿主许可与路径裁定（绝对路径、代码根
  // 归属、符号链接与逃逸段），而不是等第一次调用才失败。
  const layout = resolveSandboxLayout(manifest, grant);
  const timeoutMs = Math.min(Math.max(manifest.timeoutMs ?? 30_000, 1_000), 120_000);
  return {
    id: manifest.id,
    provider: manifest.provider,
    version: manifest.version,
    ...(manifest.hostRequirements ? { hostRequirements: manifest.hostRequirements } : {}),
    operations: [...manifest.operations],
    async invoke(operationId, input, exec) {
      const operation = manifest.operations.find((entry) => entry.id === operationId);
      if (!operation)
        throw new SandboxConnectorError(
          'sandbox_manifest_invalid',
          `sandbox connector "${manifest.id}" does not declare operation ${operationId}`
        );
      return runSandboxedOperation(layout, manifest.args, operationId, input, exec, timeoutMs);
    }
  };
}

/** 条目 `@keeco/connections/sandbox-proxy`（代次作用域，optional）。 */
export function createSandboxProxyPlugin(
  manifests: readonly SandboxConnectorManifest[],
  grant?: SandboxHostGrant
): Plugin.Object {
  if (!manifests.length)
    throw new ConnectorRegistryError(
      'connector_registry_invalid',
      'sandbox proxy requires at least one manifest'
    );
  const definitions = manifests.map((manifest) => sandboxConnectorOf(manifest, grant));
  return {
    name: 'keeco-connections-sandbox-proxy',
    inject: ['connections'],
    apply(ctx) {
      for (const definition of definitions) ctx.effect(() => ctx.connections.connector(definition));
    }
  };
}
