import { meetsMinimumVersion } from './compatibility.js';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { userInfo } from 'node:os';
import {
  nodeDiscoveryIo,
  nodeDiscoverySystem,
  parsePathDirectories,
  probeExecutable,
  SCAN_BUDGET_MS
} from './executable-discovery.js';
import { newEntityId } from '@keeco/ids';
import { object } from './rpc.js';
import { runClaudeProcess, type ClaudeProcessRunner } from './claude-process.js';
import type { ExternalAgentStore, ExternalCall } from './store.js';
import { AgentPresentation } from './agent-presentation.js';
import { ActivityPublisher } from './activity-publisher.js';
import { workspaceMcp } from './workspace-mcp.js';
import { externalMemoryInstructions, type ExternalAgentMemoryFactory } from './memory-port.js';

export const CLAUDE_PLUGIN_VERSION = '0.1.0';
export const CLAUDE_RUN_CAPABILITY = 'external.claude-code.run';
export const CLAUDE_STATUS_CAPABILITY = 'external.claude-code.status';
export const CLAUDE_RECONCILE_CAPABILITY = 'external.claude-code.reconcile';
export interface ClaudeConnectionConfig {
  executable: string;
  nativeConfiguration?: boolean;
  home: string;
  workspaceRoot: string;
  model?: string | undefined;
  apiCredentials?: { apiKey: string; baseUrl: string };
  /** Script entry parsed from an npm-style shim; detection evidence, never executed here. */
  resolvedTarget?: string | undefined;
  writable: boolean;
  timeoutMs: number;
}
export interface ClaudeInvocation {
  memory?: ExternalAgentMemoryFactory;
  present?(activity: import('./store.js').StoredExternalActivity): Promise<void>;
  ownerId: string;
  sessionId: string;
  runId: string;
  callId: string;
  prompt: string;
  authorize(): Promise<void>;
  signal: AbortSignal;
}
export type { ClaudeProcessRunner } from './claude-process.js';

export async function desktopClaudeConfig(
  configured: ClaudeConnectionConfig | null | undefined,
  dataRoot: string,
  searchPath = ''
): Promise<ClaudeConnectionConfig | null> {
  if (configured !== undefined) return configured;
  const system = nodeDiscoverySystem();
  const found = await probeExecutable(
    {
      name: 'claude',
      directories: parsePathDirectories(searchPath, system),
      budgetMs: SCAN_BUDGET_MS
    },
    nodeDiscoveryIo(),
    system
  );
  if (!found.found || !found.executable) return null;
  let executable = found.executable;
  try {
    executable = await realpath(found.executable);
  } catch {
    // A candidate found by the initial probe can disappear before realpath.
  }
  return {
    executable,
    ...(found.resolvedTarget ? { resolvedTarget: found.resolvedTarget } : {}),
    home: join(dataRoot, 'external-agents', 'claude-code', 'profile'),
    workspaceRoot: join(dataRoot, 'external-agents', 'claude-code', 'workspaces'),
    writable: false,
    timeoutMs: 180_000
  };
}

const digestOf = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unknownOutcome = () =>
  Object.assign(new Error('external_agent_outcome_unknown'), { code: 'EXTERNAL_UNKNOWN' });
const contains = (parent: string, child: string) => {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
};
const protocolId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const entityId = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

/** Uses Claude Code's documented restricted print mode, not an A2A endpoint. */
export class ClaudeConnection {
  private readonly config: Readonly<ClaudeConnectionConfig>;
  private readonly store: ExternalAgentStore;
  private readonly environment: NodeJS.ProcessEnv = {};
  private readonly stop = new AbortController();
  private readonly jobs = new Set<Promise<unknown>>();
  private closed = false;

  constructor(
    config: ClaudeConnectionConfig,
    store: ExternalAgentStore,
    private readonly runner: ClaudeProcessRunner = runClaudeProcess,
    environment: NodeJS.ProcessEnv = {}
  ) {
    if (![config.executable, config.home, config.workspaceRoot].every(isAbsolute))
      throw new Error('external_agent_absolute_paths_required');
    if (
      !Number.isInteger(config.timeoutMs) ||
      config.timeoutMs < 1000 ||
      config.timeoutMs > 600_000
    )
      throw new Error('external_agent_invalid_timeout');
    this.config = Object.freeze({
      ...config,
      ...(config.apiCredentials
        ? { apiCredentials: Object.freeze({ ...config.apiCredentials }) }
        : {})
    });
    this.store = store.forProvider('claude-code');
    for (const key of ['PATH', 'LANG', 'SystemRoot', 'WINDIR'])
      if (environment[key]) this.environment[key] = environment[key];
  }

  async status(): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error('external_agent_plugin_closed');
    const installed = await access(this.config.executable, constants.X_OK).then(
      () => true,
      () => false
    );
    return {
      provider: 'claude-code',
      protocol: 'claude-code-print-jsonl',
      pluginVersion: CLAUDE_PLUGIN_VERSION,
      installed,
      runtimeSupported: installed && process.platform !== 'win32',
      ...(installed && process.platform === 'win32'
        ? { runtimeNote: '本平台暂不支持受控委托执行；请使用其他接入方式或等待平台支持。' }
        : {}),
      compatibility: 'checked-before-dispatch',
      minimumVersion: '2.1.302',
      authenticated: 'not_checked',
      writable: this.config.writable,
      profileDirectory: this.config.home,
      executable: this.config.executable,
      control: 'runtime-restricted-file-tools',
      approvals: 'unattended-escalation-denied',
      commandExecution: false,
      memory: this.config.apiCredentials
        ? 'host-approved-memory-tools-when-connected'
        : 'explicit-task-context-only'
    };
  }

  private track<T>(job: Promise<T>): Promise<T> {
    this.jobs.add(job);
    void job.finally(() => this.jobs.delete(job)).catch(() => {});
    return job;
  }

  run(input: ClaudeInvocation): Promise<Record<string, unknown>> {
    return this.track(this.perform(input));
  }

  /** Print mode exposes no authoritative query for a lost terminal result.
   * Never use --resume as a status probe or inspect private transcript files. */
  reconcile(input: Omit<ClaudeInvocation, 'prompt'>): Promise<Record<string, unknown>> {
    return this.track(
      this.store.coordinate(`${input.ownerId}:${input.sessionId}`, async () => {
        if (this.closed) throw new Error('external_agent_plugin_closed');
        input.signal.throwIfAborted();
        await input.authorize();
        const pending = await this.store.uncertain(input.ownerId, input.sessionId);
        await input.authorize();
        return {
          provider: 'claude-code',
          checked: 0,
          unresolved: pending.length,
          retried: false,
          reason: pending.length ? 'runtime-status-query-unavailable' : null
        };
      })
    );
  }

  private async perform(input: ClaudeInvocation): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error('external_agent_plugin_closed');
    if (process.platform === 'win32')
      throw new Error(
        'external_agent_process_cleanup_unavailable: 本平台暂不支持受控委托执行；先调 external.claude-code.status 查看 runtimeSupported。'
      );
    if (![input.ownerId, input.sessionId, input.runId].every(entityId) || !input.callId)
      throw new Error('external_agent_identity_required');
    if (!input.prompt.trim() || Buffer.byteLength(input.prompt) > 128 * 1024)
      throw new Error('external_agent_prompt_limit');
    const signal = AbortSignal.any([
      input.signal,
      this.stop.signal,
      AbortSignal.timeout(this.config.timeoutMs)
    ]);
    signal.throwIfAborted();
    await input.authorize();
    return this.store.coordinate(`${input.ownerId}:${input.sessionId}`, async () => {
      signal.throwIfAborted();
      await input.authorize();
      await mkdir(this.config.home, { recursive: true, mode: 0o700 });
      await mkdir(this.config.workspaceRoot, { recursive: true, mode: 0o700 });
      const home = await realpath(this.config.home);
      const root = await realpath(this.config.workspaceRoot);
      const ordinary = join(userInfo().homedir, '.claude');
      const ordinaryHome = await realpath(ordinary).catch(() => ordinary);
      if (
        (!this.config.nativeConfiguration &&
          (contains(home, ordinaryHome) || contains(ordinaryHome, home))) ||
        contains(home, root) ||
        contains(root, home)
      )
        throw new Error('external_agent_dedicated_home_required');
      const executable = await realpath(this.config.executable);
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(executable)) hash.update(chunk);
      const binding = digestOf({
        provider: 'claude-code',
        version: CLAUDE_PLUGIN_VERSION,
        ...this.config,
        home,
        root,
        executable,
        binaryDigest: hash.digest('hex')
      });
      const digest = digestOf({ binding, prompt: input.prompt });
      const prior = await this.store.find(input.runId, input.callId);
      if (prior) {
        if (
          prior.ownerId !== input.ownerId ||
          prior.sessionId !== input.sessionId ||
          prior.digest !== digest
        )
          throw new Error('external_agent_call_conflict');
        if (prior.state !== 'completed') throw unknownOutcome();
        await input.authorize();
        signal.throwIfAborted();
        return this.result(prior, true);
      }
      if ((await this.store.uncertain(input.ownerId, input.sessionId)).length)
        throw unknownOutcome();
      const cwd = join(root, input.ownerId, input.sessionId);
      await mkdir(cwd, { recursive: true, mode: 0o700 });
      if ((await realpath(cwd)) !== cwd)
        throw new Error('external_agent_workspace_symlink_refused');
      const env: NodeJS.ProcessEnv = {
        ...this.environment,
        HOME: this.config.nativeConfiguration ? userInfo().homedir : home,
        CLAUDE_CONFIG_DIR: home,
        ...(this.config.apiCredentials
          ? {
              ANTHROPIC_API_KEY: this.config.apiCredentials.apiKey,
              ANTHROPIC_BASE_URL: this.config.apiCredentials.baseUrl
            }
          : {})
      };
      const call: ExternalCall = {
        id: newEntityId(),
        ownerId: input.ownerId,
        sessionId: input.sessionId,
        runId: input.runId,
        callId: input.callId,
        digest,
        binding,
        state: 'prepared',
        threadId: null,
        turnId: null,
        output: null
      };
      await this.store.insert(call);
      const revoked = new AbortController();
      const activeSignal = AbortSignal.any([signal, revoked.signal]);
      let polling = false;
      const timer = setInterval(() => {
        if (polling) return;
        polling = true;
        void input
          .authorize()
          .catch(() => revoked.abort())
          .finally(() => {
            polling = false;
          });
      }, 1000);
      let dispatched = false;
      const publisher = new ActivityPublisher(this.store, input.sessionId, call.id, input.present);
      let presentation: AgentPresentation | undefined;
      let mcp: Awaited<ReturnType<typeof workspaceMcp>> | undefined;
      try {
        // Bare mode accepts explicit MCP configuration without loading customizations;
        // its documented authentication contract requires an API key. OAuth keeps
        // the existing safe-mode path, which cannot expose MCP memory tools.
        const memory = this.config.apiCredentials ? input.memory : undefined;
        const launch = { command: executable, cwd, env, signal: activeSignal };
        const version = await this.runner({ ...launch, args: ['--version'] });
        // Version gate covers the restricted + safe-mode behavior verified by this adapter.
        const match = /^(\d+\.\d+\.\d+) \(Claude Code\)\s*$/.exec(version.stdout.trim());
        if (version.code !== 0 || !match || !meetsMinimumVersion(match[1], '2.1.302'))
          throw new Error('external_agent_claude_version_unsupported');
        const base = memory
          ? ['--bare', '--restricted', '--setting-sources', '']
          : this.config.nativeConfiguration
            ? ['--safe-mode', '--setting-sources', 'user']
            : ['--safe-mode', '--restricted', '--setting-sources', ''];
        const auth = await this.runner({ ...launch, args: [...base, 'auth', 'status'] });
        let account;
        try {
          account = object(JSON.parse(auth.stdout));
        } catch {
          throw new Error('external_agent_auth_status_invalid');
        }
        if (!this.config.nativeConfiguration && account.configDirectory !== home)
          throw new Error('external_agent_profile_mismatch');
        if (auth.code !== 0 || account.loggedIn !== true)
          throw new Error('external_agent_login_required');
        const thread = await this.store.thread(input.ownerId, input.sessionId, binding);
        if (thread && !protocolId(thread)) throw new Error('external_agent_session_invalid');
        const tools = [
          'Read',
          'Glob',
          'Grep',
          'TodoWrite',
          ...(this.config.writable ? ['Write', 'Edit'] : [])
        ];
        if (memory)
          mcp = await workspaceMcp(undefined, activeSignal, memory(call.id, activeSignal));
        if (mcp) env.KEECO_MEMORY_TOKEN = mcp.secret;
        const memoryTools = mcp?.toolNames.map((name) => `mcp__keeco_memory__${name}`) ?? [];
        const args = [
          ...base,
          '--print',
          '--output-format',
          'stream-json',
          '--include-partial-messages',
          '--input-format',
          'text',
          '--verbose',
          '--permission-mode',
          'dontAsk',
          '--permission-prompts',
          'none',
          '--tools',
          tools.join(','),
          '--allowedTools',
          [...tools, ...memoryTools].join(','),
          '--strict-mcp-config',
          '--mcp-config',
          mcp
            ? JSON.stringify({
                mcpServers: {
                  keeco_memory: {
                    type: 'http',
                    url: mcp.url,
                    headers: { Authorization: 'Bearer ${KEECO_MEMORY_TOKEN}' }
                  }
                }
              })
            : '{"mcpServers":{}}',
          ...(mcp ? ['--append-system-prompt', externalMemoryInstructions] : []),
          '--no-chrome',
          '--disable-slash-commands',
          '--settings',
          JSON.stringify({ disableAllHooks: true, autoMemoryEnabled: false }),
          ...(this.config.model ? ['--model', this.config.model] : []),
          ...(thread ? ['--resume', thread] : [])
        ];
        await input.authorize();
        activeSignal.throwIfAborted();
        await this.store.update(call.id, { state: 'dispatched' });
        dispatched = true;
        let initialized = false;
        let terminal = false;
        const execution = await this.runner({
          ...launch,
          args,
          input: input.prompt,
          onMessage: async (message) => {
            activeSignal.throwIfAborted();
            if (terminal) throw new Error('external_agent_message_after_result');
            if (message.type === 'system' && message.subtype === 'init') {
              if (
                initialized ||
                !protocolId(message.session_id) ||
                (thread && message.session_id !== thread) ||
                message.cwd !== cwd ||
                message.permissionMode !== 'dontAsk' ||
                !Array.isArray(message.tools) ||
                message.tools.some(
                  (tool: unknown) =>
                    typeof tool !== 'string' || ![...tools, ...memoryTools].includes(tool)
                ) ||
                !Array.isArray(message.mcp_servers) ||
                (mcp
                  ? message.mcp_servers.length !== 1 ||
                    object(message.mcp_servers[0]).name !== 'keeco_memory' ||
                    object(message.mcp_servers[0]).status !== 'connected' ||
                    memoryTools.some((tool) => !(message.tools as unknown[]).includes(tool))
                  : message.mcp_servers.length !== 0) ||
                !Array.isArray(message.additional_directories) ||
                message.additional_directories.length ||
                !meetsMinimumVersion(message.claude_code_version, '2.1.302')
              )
                throw new Error('external_agent_runtime_policy_mismatch');
              initialized = true;
              call.threadId = message.session_id;
              presentation = new AgentPresentation(call.threadId, `invocation:${call.id}`);
              await this.store.update(call.id, { threadId: call.threadId });
              await this.store.bindThread(input.ownerId, input.sessionId, binding, call.threadId);
            } else if (message.type === 'result') {
              if (
                !initialized ||
                message.session_id !== call.threadId ||
                typeof message.is_error !== 'boolean'
              )
                throw new Error('external_agent_result_mismatch');
              const success = message.subtype === 'success' && message.is_error === false;
              const errors = [
                'success',
                'error_during_execution',
                'error_max_turns',
                'error_max_budget_usd',
                'error_max_structured_output_retries'
              ];
              if (
                !success &&
                !(message.is_error === true && errors.includes(String(message.subtype)))
              )
                throw new Error('external_agent_result_unrecognized');
              if (success && typeof message.result !== 'string')
                throw new Error('external_agent_result_invalid');
              const output = success
                ? String(message.result)
                : 'Claude Code reported task failure.';
              if (Buffer.byteLength(output) > 1024 * 1024)
                throw new Error('external_agent_output_limit');
              call.state = success ? 'completed' : 'failed';
              call.output = output;
              // Protocol result ID, not a KeeCo entity ID.
              call.turnId = protocolId(message.uuid) ? message.uuid : null;
              terminal = true;
            } else if (message.type === 'control_request') {
              throw new Error('external_agent_unexpected_permission_request');
            } else if (initialized && presentation && message.session_id === call.threadId) {
              publisher.push(presentation.claude(message));
            }
          }
        });
        if (!terminal || (call.state === 'completed' && execution.code !== 0))
          throw unknownOutcome();
        if (presentation) {
          const final = presentation.finish(
            call.state === 'completed' ? 'completed' : 'failed',
            call.output ?? ''
          );
          publisher.push(final.changes);
          call.output = final.output;
        }
        // Runner verifies owned process cleanup before any terminal state is committed.
        await this.store.update(call.id, {
          state: call.state,
          output: call.output,
          turnId: call.turnId
        });
        await input.authorize();
        activeSignal.throwIfAborted();
        return this.result(call, false);
      } catch (error) {
        const uncertain = dispatched || object(error).code === 'EXTERNAL_UNKNOWN';
        await this.store.update(call.id, { state: uncertain ? 'unknown' : 'failed' });
        if (uncertain) throw unknownOutcome();
        throw error;
      } finally {
        clearInterval(timer);
        await mcp?.close();
        if (presentation) publisher.push(presentation.finish('unknown').changes);
        await publisher.close();
      }
    });
  }

  private result(call: ExternalCall, duplicate: boolean): Record<string, unknown> {
    return {
      provider: 'claude-code',
      pluginVersion: CLAUDE_PLUGIN_VERSION,
      externalCallId: call.id,
      state: call.state,
      output: call.output ?? '',
      duplicate,
      workspaceDirectory: join(this.config.workspaceRoot, call.ownerId, call.sessionId),
      provenance: 'external-agent-reported',
      memoryWrite: 'not-inferred-from-agent-output'
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stop.abort();
    await Promise.allSettled([...this.jobs]);
  }
}
