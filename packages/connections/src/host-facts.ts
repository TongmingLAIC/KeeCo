import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { HostFacts, HostPlatform } from '@keeco/contracts';
import process from 'node:process';

/**
 * 平台事实服务（§4.5，root bundle）。宿主在根作用域提供一次；业务
 * 代码只从 `ctx.hostFacts` 读取差异，不写 `identity.mode`/`isDesktop`。
 */
declare module '@keeco/cordis' {
  interface Context {
    hostFacts: HostFactsService;
  }
}

export class HostFactsService extends Service {
  constructor(
    ctx: Context,
    readonly facts: HostFacts
  ) {
    super(ctx, 'hostFacts');
  }
}

export function createHostFactsPlugin(facts: HostFacts): Plugin.Object {
  return {
    name: 'keeco-host-facts',
    apply(ctx) {
      new HostFactsService(ctx, facts);
    }
  };
}

/** The operating system this process runs on; every system other than macOS and Windows is served as Linux. */
export function currentHostPlatform(): 'darwin' | 'win32' | 'linux' {
  return process.platform === 'darwin'
    ? 'darwin'
    : process.platform === 'win32'
      ? 'win32'
      : 'linux';
}

/**
 * 桌面/移动宿主的事实（§4.5）：本机一次构造。平台/架构按进程事实，
 * CLI 记录由宿主探测后并入（无记录即未安装，认证方式如实不可用）。
 */
export function personalHostFacts(
  profile: 'desktop' | 'mobile',
  options: {
    platform?: HostPlatform;
    clis?: HostFacts['clis'];
    confidentialAppStorage?: boolean;
  } = {}
): HostFacts {
  const platform = options.platform ?? currentHostPlatform();
  return {
    profile,
    confidentialAppStorage: profile === 'desktop' && options.confidentialAppStorage === true,
    platform,
    arch: process.arch === 'x64' ? 'x64' : 'arm64',
    publicIngress: false,
    loopbackCallback: true,
    keystore: platform === 'darwin' ? 'keychain' : platform === 'win32' ? 'tpm' : 'none',
    clis: { ...(options.clis ?? {}) }
  };
}
