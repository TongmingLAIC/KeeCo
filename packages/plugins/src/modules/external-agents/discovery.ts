import { access } from 'node:fs/promises';
import { discoverNativeAcp, isNativeAcpProvider, nativeAcpCommands } from './native-acp-config.js';
import { externalAgentPlugins } from './plugin-catalog.js';
import {
  nodeDiscoveryIo,
  nodeDiscoverySystem,
  type DiscoveryPlatform
} from './executable-discovery.js';
import { probePlatformIsolation } from '@keeco/agent-runtime';
import type { ExternalAgentAvailability, ExternalAgentProvider } from '@keeco/contracts';
import { desktopCodexConfig, type CodexConnectionConfig } from './codex.js';
import { desktopClaudeConfig, type ClaudeConnectionConfig } from './claude.js';
import { desktopOpenCodeConfig, type OpenCodeConnectionConfig } from './opencode.js';
import {
  desktopAgentConfig,
  desktopAgentInstallation,
  type DesktopAgentConnectionConfig
} from './desktop-connection.js';

export const externalAgentDefinitions = externalAgentPlugins.map(({ definition }) => ({
  ...definition,
  ...(isNativeAcpProvider(definition.provider) ? nativeAcpCommands[definition.provider] : {})
}));

export const nativeAcpDefinitions = Object.fromEntries(
  externalAgentPlugins.flatMap(({ definition }) =>
    isNativeAcpProvider(definition.provider)
      ? [
          [
            definition.provider,
            { ...nativeAcpCommands[definition.provider], ...definition }
          ] as const
        ]
      : []
  )
);

export type ExternalAgentConfigurations = {
  cursor?: DesktopAgentConnectionConfig | null | undefined;
  'deepseek-harness'?: DesktopAgentConnectionConfig | null | undefined;
  openclaw?: DesktopAgentConnectionConfig | null | undefined;
  'hermes-agent'?: DesktopAgentConnectionConfig | null | undefined;
  codex?: CodexConnectionConfig | null | undefined;
  claudeCode?: ClaudeConnectionConfig | null | undefined;
  zcode?: DesktopAgentConnectionConfig | null | undefined;
  workbuddy?: DesktopAgentConnectionConfig | null | undefined;
  opencode?: OpenCodeConnectionConfig | null | undefined;
};
export interface DesktopDiscoveryOptions {
  /** In-process single-flight scan cache lifetime; 0 disables caching. */
  cacheTtlMs?: number | undefined;
  /** Injected for platform-matrix tests; defaults to the live process. */
  system?: DiscoveryPlatform | undefined;
  /** Injected for tests; defaults to probePlatformIsolation(). */
  isolation?: { osIsolation: boolean } | undefined;
}
export class DesktopExternalAgentDiscovery {
  private states = new Map<ExternalAgentProvider, ExternalAgentAvailability>();
  private scanCache?:
    { completedAt?: number; promise: Promise<ExternalAgentAvailability[]> } | undefined;
  constructor(
    private readonly configured: ExternalAgentConfigurations,
    private readonly root: string,
    private readonly path: string,
    private readonly pluginActive: (provider: ExternalAgentProvider) => boolean = () => true,
    private readonly options: DesktopDiscoveryOptions = {}
  ) {}

  scanPending() {
    return Promise.resolve([]);
  }

  async configuration(
    provider: ExternalAgentProvider
  ): Promise<
    | CodexConnectionConfig
    | ClaudeConnectionConfig
    | OpenCodeConnectionConfig
    | DesktopAgentConnectionConfig
    | null
  > {
    if (provider === 'kimi-work') return null;
    if (isNativeAcpProvider(provider))
      return this.configured[provider] !== undefined
        ? this.configured[provider]
        : (await discoverNativeAcp(provider, this.root, this.path)).config;
    if (provider === 'codex')
      return desktopCodexConfig(this.configured.codex, this.root, this.path);
    if (provider === 'claude-code')
      return desktopClaudeConfig(this.configured.claudeCode, this.root, this.path);
    if (provider === 'zcode' || provider === 'workbuddy')
      return desktopAgentConfig(provider, this.configured[provider], this.root);
    return desktopOpenCodeConfig(this.configured.opencode, this.root, this.path);
  }

  /** Read-only fixed-location discovery: never executes a candidate or reads credentials.
   * Spawns only the host toolchain / OS locator probes documented in executable-discovery.ts. */
  async scan(options?: { refresh: boolean }): Promise<ExternalAgentAvailability[]> {
    const installed = await this.installations(options?.refresh);
    return installed.map((agent) =>
      agent.installed && !this.pluginActive(agent.provider)
        ? { ...agent, available: false, state: 'disabled', message: '智能体插件未启用' }
        : agent
    );
  }

  private installations(refresh = false): Promise<ExternalAgentAvailability[]> {
    const ttl = this.options.cacheTtlMs ?? 60_000;
    const cached = this.scanCache;
    if (
      ttl > 0 &&
      cached &&
      (cached.completedAt === undefined || (!refresh && Date.now() - cached.completedAt < ttl))
    )
      return cached.promise;
    const promise = this.performScan();
    this.scanCache = { promise };
    promise.then(
      () => {
        if (this.scanCache?.promise === promise) this.scanCache.completedAt = Date.now();
      },
      () => {
        if (this.scanCache?.promise === promise) this.scanCache = undefined;
      }
    );
    return promise;
  }

  private async performScan(): Promise<ExternalAgentAvailability[]> {
    const system = this.options.system ?? nodeDiscoverySystem();
    const io = nodeDiscoveryIo();
    const agents = await Promise.all(
      externalAgentPlugins.map(async ({ definition, nativeProtocol, configuredProtocol }) => {
        if (definition.provider === 'kimi-work') {
          const installed = await access(
            '/Applications/Kimi.app/Contents/Resources/resources/daimon-bundle/app/daimon/dist/src/runner/cli.js'
          ).then(
            () => true,
            () => false
          );
          const view: ExternalAgentAvailability = {
            ...definition,
            aliases: [...definition.aliases],
            installed,
            available: false,
            state: installed ? 'unsupported' : 'not-installed',
            message: installed ? '可查看已有会话，受控续聊尚未接通' : '未检测到 Kimi Work 桌面版',
            authentication: 'not-checked'
          };
          return view;
        }
        const config = await this.configuration(definition.provider);
        const configurationKey =
          definition.provider === 'claude-code' ? 'claudeCode' : definition.provider;
        const disabled = this.configured[configurationKey] === null;
        // An explicit personal-config executable is validated as existing +
        // readable on every platform (no exec-bit gate, never executed), so the
        // configured escape hatch also reports found on win32.
        const explicit = this.configured[configurationKey] !== undefined;
        const bundle =
          definition.provider === 'zcode' || definition.provider === 'workbuddy'
            ? await desktopAgentInstallation(definition.provider)
            : undefined;
        const executableInstalled =
          !!config &&
          (await (explicit
            ? io.isReadableFile(config.executable)
            : io.isExecutableFile(config.executable)));
        const native = isNativeAcpProvider(definition.provider)
          ? await discoverNativeAcp(definition.provider, this.root, this.path)
          : null;
        const installed =
          executableInstalled || bundle?.installed === true || native?.installed === true;
        // Detection and delegation support are decoupled: installed reports
        // what is on disk everywhere; supported keeps the delegation gates.
        const supported =
          !!config &&
          (isNativeAcpProvider(definition.provider)
            ? system.platform === 'darwin'
            : ['opencode', 'zcode', 'workbuddy'].includes(definition.provider)
              ? (this.options.isolation ?? probePlatformIsolation()).osIsolation
              : system.platform !== 'win32');
        const state = disabled
          ? 'disabled'
          : !installed
            ? 'not-installed'
            : !supported
              ? 'unsupported'
              : 'available';
        const message = {
          disabled: '已在本地配置中停用',
          'not-installed': '未检测到本地安装，请安装后重新扫描',
          unsupported: native?.installed
            ? '已发现本机入口；当前运行方式或系统尚未验证，请检查安装后重新扫描'
            : bundle?.installed && !bundle.verified
              ? `已安装 ${bundle.version ?? '未知版本'}；最低支持版本为 ${bundle.expected ?? '待验证'}，暂不能委托执行。`
              : '已检测到安装；当前平台暂不支持所需的受控运行方式',
          'configuration-required': '请先配置 OpenCode 模型及模型服务访问地址',
          available: isNativeAcpProvider(definition.provider)
            ? '使用智能体本机登录与模型；协议和模型访问将在委托任务时验证'
            : '已检测到安装；首次使用仍需完成专用配置目录的认证'
        }[state];
        const view: ExternalAgentAvailability = {
          ...definition,
          ...(config && nativeProtocol && configuredProtocol
            ? {
                connectionProtocol:
                  'nativeConfiguration' in config && config.nativeConfiguration
                    ? nativeProtocol
                    : configuredProtocol
              }
            : {}),
          aliases: [...definition.aliases],
          installed,
          available: state === 'available',
          state,
          message,
          authentication: 'not-checked'
        };
        return view;
      })
    );
    for (const agent of agents) this.states.set(agent.provider, agent);
    return agents;
  }

  capabilityAvailability(id: string): { registered?: false; unavailableReason?: string } {
    const provider = externalAgentPlugins.find(({ definition }) =>
      id.startsWith(`external.${definition.provider}.`)
    )?.definition.provider;
    if (provider && !this.pluginActive(provider))
      return { registered: false, unavailableReason: '智能体插件未启用' };
    const state = provider ? this.states.get(provider) : undefined;
    return state && !state.available ? { registered: false, unavailableReason: state.message } : {};
  }

  async require(provider: ExternalAgentProvider) {
    const state = (await this.scan()).find((entry) => entry.provider === provider);
    if (!state?.available) throw new Error(`external_agent_${state?.state ?? 'unavailable'}`);
    const config = await this.configuration(provider);
    if (!config) throw new Error('external_agent_unavailable');
    return config;
  }
}

export { externalAgentDelegationPlatformSupported } from './delegation-platform.js';
