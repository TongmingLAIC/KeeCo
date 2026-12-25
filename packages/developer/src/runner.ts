import type { ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  macosSystemReadRoots,
  mergeDenyRead,
  seatbeltAvailable,
  spawnOwned,
  terminateProcessGroup,
  writeToolSeatbelt
} from '@keeco/agent-runtime/isolation';
import { pluginPackageNameSchema, pluginPackagePathSchema } from '@keeco/contracts';
import { suppliedPackages } from './dependencies.js';
import type { ProjectFile } from './problems.js';
import {
  runnerMessage,
  type FromRunner,
  type LogLevel,
  type RunnerFailure,
  type ToRunner
} from './runner-protocol.js';

export interface NetworkRequest {
  method: string;
  url: string;
  headers: [string, string][];
  body?: Uint8Array;
}
export interface NetworkResponse {
  url: string;
  status: number;
  headers: [string, string][];
  body: Uint8Array;
}
/** Why the parent did not send a request. The code sees the message; the caller reads the code. */
export class NetworkRefusal extends Error {
  constructor(
    readonly code:
      'network_undeclared' | 'network_not_allowed' | 'network_write' | 'network_unrecorded',
    message: string,
    readonly origin?: string
  ) {
    super(message);
  }
}
export interface RunnerCall {
  operation: string;
  input: unknown;
  /** Reaches the handler as its `call`. Never carries a proof or a credential. */
  call?: Record<string, unknown>;
  signal?: AbortSignal;
  timeoutMs?: number;
  network(request: NetworkRequest, signal: AbortSignal): Promise<NetworkResponse>;
  log?(level: LogLevel, text: string): void;
}
export type RunnerErrorCode = 'start' | 'failed' | 'timeout' | 'canceled' | 'crashed' | 'isolation';
export class RunnerError extends Error {
  constructor(
    readonly code: RunnerErrorCode,
    message: string,
    readonly failure?: RunnerFailure,
    readonly packageRoot?: string
  ) {
    super(message);
  }
}

export const hasIsolation = seatbeltAvailable;
const MAX_MESSAGE = 16 * 1024 * 1024;
const START_TIMEOUT = 15_000;

const here = dirname(fileURLToPath(import.meta.url));
function hostScript() {
  const script = [join(here, 'runner-host.js'), join(here, '../dist/runner-host.js')].find((path) =>
    existsSync(path)
  );
  if (!script) throw new RunnerError('start', '找不到隔离运行器，请重新构建开发者工具。');
  return script;
}

interface Pending {
  call: RunnerCall;
  stop: AbortController;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** One package running in a process of its own, until it is closed, crashes or overruns. */
export class CapabilityRunner {
  private readonly pending = new Map<string, Pending>();
  private readonly startLogs: { level: LogLevel; text: string }[] = [];
  private sequence = 0;
  private buffer = '';
  private ended: RunnerError | undefined;
  private started!: { resolve(operations: string[]): void; reject(error: Error): void };
  operations: string[] = [];
  /** Where the package lies, to read file names out of a stack. */
  readonly packageRoot: string;

  private constructor(
    private readonly child: ChildProcess,
    private readonly root: string,
    packageName: string
  ) {
    this.packageRoot = join(root, 'package/node_modules', packageName);
    child.on('error', (error) => this.end(new RunnerError('start', error.message)));
    child.on('exit', (code, signal) =>
      this.end(new RunnerError('crashed', `运行进程已退出（${signal ?? code}）。`))
    );
    child.stdin!.on('error', () => undefined);
    for (const [stream, level] of [
      [child.stdout!, 'info'],
      [child.stderr!, 'error']
    ] as const)
      stream.setEncoding('utf8').on('data', (text: string) => this.log(undefined, level, text));
    (child.stdio[3] as Readable).setEncoding('utf8').on('data', (chunk: string) => {
      if (this.ended) return;
      this.buffer += chunk;
      if (this.buffer.length > MAX_MESSAGE) {
        this.end(new RunnerError('crashed', '返回的内容超过 16 MB。'));
        return;
      }
      for (let at; (at = this.buffer.indexOf('\n')) >= 0;) {
        const line = this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at + 1);
        try {
          this.receive(runnerMessage.parse(JSON.parse(line)));
        } catch {
          this.end(new RunnerError('crashed', '运行进程返回了无法识别的内容。'));
          return;
        }
      }
    });
  }

  static async start(options: {
    packageName: string;
    files: readonly ProjectFile[];
    modules: { name: string; config: unknown }[];
    capabilities: readonly string[];
    /** Set once the owner agreed to run the code on a system that cannot confine it. */
    unconfined?: boolean;
    signal?: AbortSignal;
  }): Promise<CapabilityRunner> {
    if (options.signal?.aborted) throw new RunnerError('canceled', '运行已取消。');
    pluginPackageNameSchema.parse(options.packageName);
    if (!hasIsolation() && !options.unconfined)
      throw new RunnerError('isolation', '这个系统还不能隔离运行代码。');
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-capability-')));
    try {
      const content = join(root, 'package');
      const scratch = join(root, 'scratch');
      const home = join(content, 'node_modules', options.packageName);
      await mkdir(scratch, { recursive: true });
      const supplied = suppliedPackages(options.files);
      for (const file of options.files) {
        if (options.signal?.aborted) throw new RunnerError('canceled', '运行已取消。');
        pluginPackagePathSchema.parse(file.path);
        const owner = supplied.find(({ prefix }) => file.path.startsWith(prefix));
        const path = owner
          ? join(content, 'node_modules', owner.name, file.path.slice(owner.prefix.length))
          : join(home, file.path);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, file.content, { flag: 'wx' });
      }
      const entry = join(content, 'entry.mjs');
      await writeFile(entry, 'export const load = (name) => import(name);\n');
      const script = join(content, 'runner.mjs');
      await copyFile(hostScript(), script);
      const argv = [process.execPath, '--max-old-space-size=512', script];
      const confined = hasIsolation()
        ? [
            ...writeToolSeatbelt(scratch, {
              denyRead: mergeDenyRead(),
              readRoots: [
                ...macosSystemReadRoots(),
                realpathSync(process.execPath),
                content,
                scratch
              ]
            }).argvPrefix,
            ...argv
          ]
        : argv;
      const child = spawnOwned(confined, {
        cwd: scratch,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        env: { TMPDIR: scratch, HOME: scratch, LANG: 'en_US.UTF-8', NODE_NO_WARNINGS: '1' }
      });
      const runner = new CapabilityRunner(child, root, options.packageName);
      const ready = new Promise<string[]>((resolve, reject) => {
        runner.started = { resolve, reject };
      });
      const timer = setTimeout(
        () => runner.end(new RunnerError('start', '启动超过 15 秒仍未完成。')),
        START_TIMEOUT
      );
      const cancel = () => runner.end(new RunnerError('canceled', '运行已取消。'));
      options.signal?.addEventListener('abort', cancel, { once: true });
      if (options.signal?.aborted) cancel();
      runner.send({
        type: 'start',
        entry: pathToFileURL(entry).href,
        modules: options.modules.map(({ name, config }) => ({ name, config })),
        capabilities: options.capabilities
      });
      try {
        runner.operations = await ready;
        return runner;
      } catch (error) {
        await runner.close();
        throw error;
      } finally {
        options.signal?.removeEventListener('abort', cancel);
        clearTimeout(timer);
      }
    } catch (error) {
      await rm(root, { recursive: true, force: true });
      throw error;
    }
  }

  get alive() {
    return !this.ended;
  }
  /** Output before the first call. */
  get startOutput(): readonly { level: LogLevel; text: string }[] {
    return this.startLogs;
  }

  async call(call: RunnerCall): Promise<unknown> {
    if (this.ended) throw this.ended;
    if (call.signal?.aborted) throw new RunnerError('canceled', '运行已取消。');
    const id = String(++this.sequence);
    const stop = new AbortController();
    const timeoutMs = call.timeoutMs ?? 30_000;

    const settled = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { call, stop, resolve, reject });
    });
    const cancel = (error: RunnerError) => {
      this.send({ type: 'cancel', id });
      this.end(error);
    };
    const timer = setTimeout(
      () => cancel(new RunnerError('timeout', `运行超过 ${timeoutMs / 1000} 秒，已停止。`)),
      timeoutMs
    );
    const aborted = () => cancel(new RunnerError('canceled', '运行已取消。'));
    call.signal?.addEventListener('abort', aborted, { once: true });
    this.send({
      type: 'call',
      id,
      operation: call.operation,
      input: call.input,
      call: { id, key: id, origin: 'user', ...call.call }
    });
    try {
      return await settled;
    } finally {
      clearTimeout(timer);
      call.signal?.removeEventListener('abort', aborted);
      stop.abort();
      this.pending.delete(id);
    }
  }

  async close(): Promise<void> {
    this.end(new RunnerError('canceled', '运行进程已关闭。'));
    await terminateProcessGroup(this.child, { graceMs: 200 }).catch(() => undefined);
    await rm(this.root, { recursive: true, force: true });
  }

  private send(message: ToRunner) {
    this.child.stdin!.write(`${JSON.stringify(message)}\n`);
  }
  private log(id: string | undefined, level: LogLevel, text: string) {
    text = text.slice(0, 16384);
    const pending = id ? this.pending.get(id) : [...this.pending.values()].at(-1);
    if (pending) pending.call.log?.(level, text);
    else if (this.startLogs.length < 200) this.startLogs.push({ level, text });
  }
  private end(error: RunnerError) {
    if (this.ended) return;
    this.ended = error;
    this.started?.reject(error);
    for (const { reject, stop } of this.pending.values()) {
      stop.abort();
      reject(error);
    }
    this.pending.clear();
    this.child.kill('SIGKILL');
  }
  private receive(message: FromRunner) {
    if (message.type === 'ready') this.started.resolve(message.operations);
    else if (message.type === 'crash')
      this.end(
        new RunnerError(
          this.operations.length || this.pending.size ? 'crashed' : 'start',
          message.error.message,
          message.error,
          this.packageRoot
        )
      );
    else if (message.type === 'log') this.log(message.call, message.level, message.text);
    else if (message.type === 'fetch') void this.fetch(message);
    else {
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.type === 'result') pending?.resolve(message.value);
      else pending?.reject(new RunnerError('failed', message.error.message, message.error));
    }
  }
  private async fetch(message: Extract<FromRunner, { type: 'fetch' }>) {
    const pending = this.pending.get(message.call);
    if (!pending) return;
    try {
      const response = await pending.call.network(
        {
          method: message.method,
          url: message.url,
          headers: message.headers,
          ...(message.body ? { body: Buffer.from(message.body, 'base64') } : {})
        },
        pending.stop.signal
      );
      this.send({
        type: 'response',
        id: message.id,
        url: response.url,
        status: response.status,
        headers: response.headers,
        body: Buffer.from(response.body).toString('base64')
      });
    } catch (cause) {
      this.send({
        type: 'response',
        id: message.id,
        error: cause instanceof Error ? cause.message : String(cause),
        code: cause instanceof NetworkRefusal ? cause.code : 'network_failed'
      });
    }
  }
}
