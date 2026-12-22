import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { newEntityId } from '@keeco/ids';
import type { CuaCallResult } from './cli-client.js';
import { verifyDriverInstallation } from './verify.js';

type Pending = {
  resolve: (result: CuaCallResult) => void;
  timer: ReturnType<typeof setTimeout>;
  stage?: string;
};

const disconnected = (): CuaCallResult => ({
  ok: false,
  kind: 'transport',
  message: '电脑操作服务已断开，先核实上次操作的结果。'
});

/** One private pipe owns the AX references. Screenshots never use renderer or filesystem paths. */
export class NativeComputerClient {
  private child?: ChildProcessWithoutNullStreams | undefined;
  private pending?: Pending | undefined;
  private queue = Promise.resolve();
  private readonly images = new Map<string, Uint8Array | null>();
  private closed = false;

  constructor(
    private readonly binary: { binaryPath: string; sha256: string; controllerPid: number },
    private readonly os: 'macos' | 'windows',
    private readonly authorized: (tool: string) => Promise<boolean>
  ) {}

  async stageDir() {
    const id = newEntityId();
    this.images.set(id + '/shot.png', null);
    return id;
  }
  async readStaged(path: string) {
    const bytes = this.images.get(path);
    if (!bytes) throw Error('native_capture_unavailable');
    return bytes;
  }
  async dropStaged(dir: string) {
    this.images.delete(dir + '/shot.png');
  }

  private finish(result: CuaCallResult) {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    this.pending.resolve(result);
    this.pending = undefined;
  }
  private disconnect(child: ChildProcessWithoutNullStreams) {
    if (child !== this.child) return;
    this.child = undefined;
    this.closed = true;
    if (child.exitCode === null) child.kill();
    this.finish(disconnected());
  }

  private async start() {
    const verified = await verifyDriverInstallation({
      binaryPath: this.binary.binaryPath,
      expectedSha256: this.binary.sha256
    });
    if (!verified.ok || this.closed) throw Error('native_driver_unavailable');
    const child = spawn(this.binary.binaryPath, [String(this.binary.controllerPid)], {
      stdio: 'pipe',
      windowsHide: true,
      env:
        this.os === 'windows'
          ? {
              SystemRoot: process.env.SystemRoot,
              WINDIR: process.env.SystemRoot,
              TEMP: process.env.TEMP,
              TMP: process.env.TMP
            }
          : { HOME: process.env.HOME, LANG: 'en_US.UTF-8', PATH: '/usr/bin:/bin' }
    });
    this.child = child;
    let buffer = '';
    child.stderr.resume();
    child.once('error', () => this.disconnect(child));
    child.stdin.on('error', () => this.disconnect(child));
    child.once('close', () => this.disconnect(child));
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (this.child !== child) return;
      buffer += chunk;
      if (buffer.length > 4 * 1024 * 1024 || !this.pending) return this.disconnect(child);
      if (!buffer.includes('\n')) return;
      try {
        const result = JSON.parse(buffer);
        buffer = '';
        if (result.error) {
          this.finish({
            ok: false,
            kind: result.error === 'permission_required' ? 'permission_pending' : 'tool_error',
            message: JSON.stringify({ code: result.error }).slice(0, 400)
          });
          return;
        }
        const image = result.jpeg ?? result.png;
        if (image !== undefined) {
          const stage = this.pending.stage;
          if (!stage || !this.images.has(stage) || typeof image !== 'string')
            throw Error('unexpected_native_frame');
          this.images.set(stage, Buffer.from(image, 'base64'));
          if (result.jpeg !== undefined) result.mime = 'image/jpeg';
          delete result.jpeg;
          delete result.png;
        }
        this.finish({ ok: true, json: result });
      } catch {
        this.disconnect(child);
      }
    });
    return child;
  }

  call(tool: string, args: Record<string, unknown>): Promise<CuaCallResult> {
    const operation = this.queue
      .then(async (): Promise<CuaCallResult> => {
        if (tool === 'end_session') {
          this.closed = true;
          this.child?.stdin.end();
          this.images.clear();
          return { ok: true, json: {} };
        }
        if (this.closed) return disconnected();
        // Never replay a command on a replacement helper after losing its process/window identity.
        if (
          !this.child &&
          !['check_permissions', 'request_permissions', 'list_apps', 'launch_app'].includes(tool)
        )
          return disconnected();
        const cleanup = tool === 'kill_app' || tool === 'detach_desktop';
        const refused = {
          ok: false,
          kind: 'permission_pending',
          message: '电脑操作授权已撤销。'
        } as const;
        if (!this.child && !(await this.authorized(tool))) return refused;
        const child = this.child ?? (await this.start());
        const { screenshot_out_file: stage, ...input } = args;
        if (!cleanup && !(await this.authorized(tool))) return refused;
        if (this.child !== child) return disconnected();
        return new Promise<CuaCallResult>((resolve) => {
          this.pending = {
            resolve,
            timer: setTimeout(() => this.disconnect(child), 20_000),
            ...(typeof stage === 'string' ? { stage } : {})
          };
          child.stdin.write(JSON.stringify({ tool, args: input }) + '\n');
        });
      })
      .catch(disconnected);
    this.queue = operation.then(() => {});
    return operation;
  }
}
