import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export type LocalSandboxReadiness =
  | { ready: true; imageId: string }
  | {
      ready: false;
      code:
        | 'checking'
        | 'native_unavailable'
        | 'native_unsupported'
        | 'docker_missing'
        | 'docker_unavailable'
        | 'image_unavailable'
        | 'closed';
      message: string;
    };
export interface LocalSandboxReadinessOwner {
  refresh(force?: boolean): Promise<LocalSandboxReadiness>;
  capabilityAvailability(id: string): { registered?: false; unavailableReason?: string };
  close(): void;
}
export const unavailable = (
  code: Exclude<LocalSandboxReadiness, { ready: true }>['code']
): LocalSandboxReadiness => ({
  ready: false,
  code,
  message: {
    native_unavailable: '原生代码沙箱不可用。',
    native_unsupported:
      '当前操作系统没有原生代码沙箱。请将 personal.codingSandbox 设为 auto 或 docker，通过 Docker 运行项目命令。',
    checking: '正在检查项目命令运行环境。',
    docker_missing:
      '未找到 Docker，项目命令暂不可用。补救：安装并启动 Docker Desktop（https://www.docker.com/products/docker-desktop/），或确认 docker 命令在 PATH 中，然后重试。',
    docker_unavailable:
      '无法连接 Docker，请启动 Docker Desktop 后重试；守护进程未就绪时（docker version 仍报错）等待其就绪后再试。',
    image_unavailable:
      '项目运行时镜像尚未准备好，项目命令暂不可用。补救：在本机执行 docker build -t keeco-project-runtime:local - < deploy/project-runtime.Dockerfile 准备镜像；配置了其他 sandboxImage 时构建对应镜像。系统不会自动拉取或构建镜像。',
    closed: '项目命令运行环境已关闭。'
  }[code]
});

/** Host readiness only; this never grants resource or command authority. */
export function createLocalSandboxReadiness(
  image: string,
  dependencies: {
    execute?: (args: string[], signal: AbortSignal) => Promise<string>;
    now?: () => number;
  } = {}
): LocalSandboxReadinessOwner {
  const lifetime = new AbortController();
  const now = dependencies.now ?? Date.now;
  const probe =
    dependencies.execute ??
    (async (args, signal) =>
      (
        await execute('docker', args, {
          timeout: 2_000,
          killSignal: 'SIGKILL',
          maxBuffer: 4096,
          windowsHide: true,
          signal
        })
      ).stdout);
  let state: LocalSandboxReadiness = unavailable('checking');
  let expiresAt = 0;
  let pending: Promise<LocalSandboxReadiness> | undefined;
  const inspect = async (): Promise<LocalSandboxReadiness> => {
    try {
      await probe(['version', '--format', '{{.Server.Version}}'], lifetime.signal);
    } catch (error) {
      return unavailable(
        error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
          ? 'docker_missing'
          : 'docker_unavailable'
      );
    }
    if (lifetime.signal.aborted) return unavailable('closed');
    try {
      const imageId = (
        await probe(['image', 'inspect', image, '--format', '{{.Id}}'], lifetime.signal)
      ).trim();
      return /^sha256:[a-f0-9]{64}$/.test(imageId)
        ? { ready: true, imageId }
        : unavailable('image_unavailable');
    } catch {
      return unavailable('image_unavailable');
    }
  };
  return {
    async refresh(force = false): Promise<LocalSandboxReadiness> {
      if (lifetime.signal.aborted) return unavailable('closed');
      if (pending) return pending;
      if (!force && now() < expiresAt) return state;
      pending = inspect()
        .then((result) => {
          state = lifetime.signal.aborted ? unavailable('closed') : result;
          expiresAt = now() + 5_000;
          return state;
        })
        .finally(() => {
          pending = undefined;
        });
      return pending;
    },
    capabilityAvailability(id: string): { registered?: false; unavailableReason?: string } {
      return id === 'project.process.run' && !state.ready
        ? { registered: false, unavailableReason: state.message }
        : {};
    },
    close() {
      lifetime.abort();
      state = unavailable('closed');
    }
  };
}
