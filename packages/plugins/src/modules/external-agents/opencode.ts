import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { userInfo } from 'node:os';
import { newEntityId } from '@keeco/ids';
import { probePlatformIsolation } from '@keeco/agent-runtime';
import {
  nodeDiscoveryIo,
  nodeDiscoverySystem,
  parsePathDirectories,
  probeExecutable,
  SCAN_BUDGET_MS
} from './executable-discovery.js';
import {
  AcpClientRole,
  InMemoryAcpProtocolStore,
  executionPrincipalFromTransport,
  type AcpClientConnection
} from '@keeco/protocol-acp';
import { createOpenCodeHost, type OpenCodeHostFactory } from './opencode-host.js';
import type { ExternalAgentStore, ExternalCall } from './store.js';
import { AgentPresentation } from './agent-presentation.js';
import { ActivityPublisher } from './activity-publisher.js';

export const OPENCODE_PLUGIN_VERSION = '0.1.0';
export const OPENCODE_RUN_CAPABILITY = 'external.opencode.run';
export const OPENCODE_STATUS_CAPABILITY = 'external.opencode.status';
export const OPENCODE_RECONCILE_CAPABILITY = 'external.opencode.reconcile';
export type { OpenCodeHostFactory } from './opencode-host.js';
export interface OpenCodeConnectionConfig {
  executable: string;
  home: string;
  workspaceRoot: string;
  /** Validated historical directory locator; never an identity or credential. */
  profileDirectoryKey?: string;
  model?: string | undefined;
  apiCredentials?: { apiKey: string; baseUrl: string };
  writable: boolean;
  timeoutMs: number;
  egressHosts: readonly string[];
}
export interface OpenCodeInvocation {
  present?(activity: import('./store.js').StoredExternalActivity): Promise<void>;
  ownerId: string;
  sessionId: string;
  runId: string;
  callId: string;
  prompt: string;
  executionScope?: { tenantId: string; workspaceId: string } | undefined;
  authorize(): Promise<void>;
  signal: AbortSignal;
}

export async function desktopOpenCodeConfig(
  configured: OpenCodeConnectionConfig | null | undefined,
  dataRoot: string,
  searchPath = ''
): Promise<OpenCodeConnectionConfig | null> {
  if (configured !== undefined) return configured;
  const system = nodeDiscoverySystem();
  const found = await probeExecutable(
    {
      name: 'opencode',
      // The user-specific `.opencode/bin` convention stays a documented extra.
      directories: [
        ...parsePathDirectories(searchPath, system),
        join(userInfo().homedir, '.opencode', 'bin')
      ],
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
    // Discovery does not start or authorize an external runtime.
  }
  return {
    executable,
    home: join(dataRoot, 'external-agents', 'opencode', 'profile'),
    workspaceRoot: join(dataRoot, 'external-agents', 'opencode', 'workspaces'),
    writable: false,
    timeoutMs: 180_000,
    egressHosts: []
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

export class OpenCodeConnection {
  private readonly config: Readonly<OpenCodeConnectionConfig>;
  private readonly store: ExternalAgentStore;
  private readonly stop = new AbortController();
  private readonly jobs = new Set<Promise<unknown>>();
  private closed = false;

  constructor(
    config: OpenCodeConnectionConfig,
    store: ExternalAgentStore,
    private readonly factory: OpenCodeHostFactory = createOpenCodeHost
  ) {
    if (
      config.profileDirectoryKey &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        config.profileDirectoryKey
      )
    )
      throw new Error('external_agent_profile_reference_invalid');
    if (![config.executable, config.home, config.workspaceRoot].every(isAbsolute))
      throw new Error('external_agent_absolute_paths_required');
    if (
      !Number.isInteger(config.timeoutMs) ||
      config.timeoutMs < 1000 ||
      config.timeoutMs > 600_000
    )
      throw new Error('external_agent_invalid_timeout');
    if (
      config.egressHosts.length > 16 ||
      config.egressHosts.some((origin) => {
        const url = URL.parse(origin);
        return (
          !url ||
          !['https:', 'http:'].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.pathname !== '/' ||
          url.search ||
          url.hash
        );
      })
    )
      throw new Error('external_agent_egress_origins_required');
    this.config = Object.freeze({
      ...config,
      ...(config.apiCredentials
        ? { apiCredentials: Object.freeze({ ...config.apiCredentials }) }
        : {}),
      egressHosts: Object.freeze([...config.egressHosts])
    });
    this.store = store.forProvider('opencode');
  }

  async status(ownerId?: string): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error('external_agent_plugin_closed');
    if (
      ownerId &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ownerId)
    )
      throw new Error('external_agent_identity_required');
    const installed = await access(this.config.executable, constants.X_OK).then(
      () => true,
      () => false
    );
    return {
      provider: 'opencode',
      protocol: 'acp-v1',
      pluginVersion: OPENCODE_PLUGIN_VERSION,
      installed,
      runtimeSupported: installed && probePlatformIsolation().osIsolation,
      authenticated: 'not_checked',
      modelConfigured: !!this.config.model,
      egressHosts: this.config.egressHosts,
      profileDirectory: ownerId
        ? join(this.config.home, this.config.profileDirectoryKey ?? ownerId)
        : null,
      profileRoot: this.config.home,
      executable: this.config.executable,
      writable: this.config.writable,
      control: 'os-isolated-acp',
      approvals: 'default-deny',
      memory: 'explicit-task-context-only'
    };
  }
  private track<T>(job: Promise<T>): Promise<T> {
    this.jobs.add(job);
    void job.finally(() => this.jobs.delete(job)).catch(() => {});
    return job;
  }
  run(input: OpenCodeInvocation): Promise<Record<string, unknown>> {
    return this.track(this.perform(input));
  }
  reconcile(input: Omit<OpenCodeInvocation, 'prompt'>): Promise<Record<string, unknown>> {
    return this.track(
      this.store.coordinate(`${input.ownerId}:${input.sessionId}`, async () => {
        if (this.closed) throw new Error('external_agent_plugin_closed');
        input.signal.throwIfAborted();
        await input.authorize();
        const pending = await this.store.uncertain(input.ownerId, input.sessionId);
        await input.authorize();
        return {
          provider: 'opencode',
          checked: 0,
          unresolved: pending.length,
          retried: false,
          reason: pending.length ? 'acp-v1-terminal-query-unavailable' : null
        };
      })
    );
  }

  private async perform(input: OpenCodeInvocation): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error('external_agent_plugin_closed');
    const entity = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    if (
      ![input.ownerId, input.sessionId, input.runId].every((id) => entity.test(id)) ||
      !input.callId ||
      !input.executionScope?.tenantId ||
      !input.executionScope.workspaceId
    )
      throw new Error('external_agent_identity_required');
    if (!input.prompt.trim() || Buffer.byteLength(input.prompt) > 128 * 1024)
      throw new Error('external_agent_prompt_limit');
    if (!this.config.model) throw new Error('external_agent_model_configuration_required');
    const signal = AbortSignal.any([
      input.signal,
      this.stop.signal,
      AbortSignal.timeout(this.config.timeoutMs)
    ]);
    signal.throwIfAborted();
    await input.authorize();
    const scope = { ...input.executionScope };
    return this.store.coordinate(`${input.ownerId}:${input.sessionId}`, async () => {
      signal.throwIfAborted();
      await input.authorize();
      await mkdir(this.config.home, { recursive: true, mode: 0o700 });
      await mkdir(this.config.workspaceRoot, { recursive: true, mode: 0o700 });
      const homeRoot = await realpath(this.config.home),
        root = await realpath(this.config.workspaceRoot);
      const userHome = userInfo().homedir;
      for (const ordinary of [
        join(userHome, '.opencode'),
        join(userHome, '.config', 'opencode'),
        join(userHome, '.local', 'share', 'opencode'),
        join(userHome, '.cache', 'opencode')
      ]) {
        const path = await realpath(ordinary).catch(() => ordinary);
        if (contains(homeRoot, path) || contains(path, homeRoot))
          throw new Error('external_agent_dedicated_home_required');
      }
      if (contains(homeRoot, root) || contains(root, homeRoot))
        throw new Error('external_agent_dedicated_home_required');
      const home = join(homeRoot, this.config.profileDirectoryKey ?? input.ownerId);
      await mkdir(home, { recursive: true, mode: 0o700 });
      if ((await realpath(home)) !== home)
        throw new Error('external_agent_profile_symlink_refused');
      const executable = await realpath(this.config.executable);
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(executable)) hash.update(chunk);
      const executableSha256 = hash.digest('hex');
      const binding = digestOf({
        provider: 'opencode',
        version: OPENCODE_PLUGIN_VERSION,
        ...this.config,
        home,
        root,
        executable,
        executableSha256
      });
      const digest = digestOf({ binding, prompt: input.prompt, scope });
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
      const cwd = join(root, this.config.profileDirectoryKey ?? input.ownerId, input.sessionId);
      await mkdir(cwd, { recursive: true, mode: 0o700 });
      if ((await realpath(cwd)) !== cwd)
        throw new Error('external_agent_workspace_symlink_refused');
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
      const active = AbortSignal.any([signal, revoked.signal]);
      let managed: Awaited<ReturnType<OpenCodeHostFactory>> | undefined;
      let role: AcpClientRole | undefined;
      let connection: AcpClientConnection | undefined;
      let closeWork: Promise<void> | undefined;
      let dispatched = false;
      let polling = false;
      let escalation: NodeJS.Timeout | undefined;
      let drain: Promise<void> | undefined;
      const publisher = new ActivityPublisher(this.store, input.sessionId, call.id, input.present);
      let presentation: AgentPresentation | undefined;
      const close = () =>
        (closeWork ??= (async () => {
          const outcomes = await Promise.allSettled([role?.close(), managed?.close()]);
          if (outcomes.some((outcome) => outcome.status === 'rejected')) throw unknownOutcome();
        })());
      const cancel = () => {
        if (call.threadId) void connection?.cancel(call.threadId).catch(() => {});
        escalation ??= setTimeout(() => {
          void close().catch(() => {});
        }, 1500);
      };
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
      try {
        managed = await this.factory({
          executable,
          executableSha256,
          home,
          cwd,
          model: this.config.model!,
          ...(this.config.apiCredentials ? { apiCredentials: this.config.apiCredentials } : {}),
          writable: this.config.writable,
          egressHosts: this.config.egressHosts,
          signal: active
        });
        active.throwIfAborted();
        const facts = new InMemoryAcpProtocolStore();
        const principal = { kind: 'user' as const, id: input.ownerId, ...scope };
        role = new AcpClientRole({
          registry: {
            get: async (peerId) =>
              peerId === 'opencode'
                ? {
                    peerId,
                    name: 'OpenCode',
                    command: executable,
                    args: ['acp'],
                    cwd,
                    trust: 'untrusted'
                  }
                : null,
            list: async () => []
          },
          authorization: {
            authenticate: async () => principal,
            executionPrincipalOf: executionPrincipalFromTransport,
            async authorize(_principal, operation) {
              // Stopping an owned task remains possible after its grant is revoked.
              if (operation.kind !== 'outbound-cancel') {
                active.throwIfAborted();
                await input.authorize();
              }
              return { allowed: true };
            }
          },
          protocolStore: facts,
          host: managed.host,
          permissions: { decide: async () => ({ outcome: 'cancelled' }) },
          config: {
            clientInfo: { name: 'keeco', version: OPENCODE_PLUGIN_VERSION },
            initializeTimeoutMs: Math.min(this.config.timeoutMs, 15_000),
            requestTimeoutMs: this.config.timeoutMs,
            cancelGraceMs: 1500,
            maxOutputBytes: 1024 * 1024
          }
        });
        active.addEventListener('abort', cancel, { once: true });
        active.throwIfAborted();
        connection = await role.connect({ peerId: 'opencode', principal });
        await managed.verify();
        const thread = await this.store.thread(input.ownerId, input.sessionId, binding);
        const session = thread
          ? await connection.loadSession(cwd, thread)
          : await connection.newSession(cwd);
        call.threadId = session.sessionId;
        presentation = new AgentPresentation(call.threadId, call.id);
        await this.store.update(call.id, { threadId: call.threadId });
        await this.store.bindThread(input.ownerId, input.sessionId, binding, call.threadId);
        await input.authorize();
        active.throwIfAborted();
        await this.store.update(call.id, { state: 'dispatched' });
        dispatched = true;
        const turn = await connection.beginTurn({
          sessionId: call.threadId,
          turnKey: call.id,
          promptText: input.prompt,
          cancellationSignal: active
        });
        // Consume only user-visible ACP facts; never expose thought chunks or replay loaded history.
        drain = (async () => {
          for (;;) {
            const next = await turn.updates();
            if (next.done) break;
            if (next.value.sessionId === call.threadId)
              publisher.push(
                presentation!.acp(next.value.update as unknown as Record<string, unknown>)
              );
          }
        })();
        void drain.catch(() => {});
        const result = await turn.result;
        await close();
        await drain;
        call.state =
          result.stopReason === 'end_turn'
            ? 'completed'
            : result.stopReason === 'cancelled'
              ? 'interrupted'
              : 'failed';
        const final = presentation.finish(call.state, result.outputText);
        publisher.push(final.changes);
        call.output = final.output;
        await this.store.update(call.id, { state: call.state, output: call.output });
        await input.authorize();
        if (result.stopReason !== 'cancelled') active.throwIfAborted();
        return this.result(call, false);
      } catch (error) {
        let uncertain = dispatched;
        try {
          await close();
        } catch {
          uncertain = true;
        }
        await this.store.update(call.id, { state: uncertain ? 'unknown' : 'failed' });
        if (uncertain) throw unknownOutcome();
        // Never expose peer diagnostics, paths to credentials or raw protocol errors.
        if (error instanceof Error && error.message.startsWith('external_agent_')) throw error;
        // eslint-disable-next-line preserve-caught-error -- Peer diagnostics can contain credentials; never retain their raw cause.
        throw new Error('external_agent_acp_connection_failed');
      } finally {
        clearInterval(timer);
        clearTimeout(escalation);
        active.removeEventListener('abort', cancel);
        if (presentation) publisher.push(presentation.finish('unknown').changes);
        await publisher.close();
      }
    });
  }
  private result(call: ExternalCall, duplicate: boolean): Record<string, unknown> {
    return {
      provider: 'opencode',
      protocol: 'acp-v1',
      pluginVersion: OPENCODE_PLUGIN_VERSION,
      externalCallId: call.id,
      state: call.state,
      output: call.output ?? '',
      duplicate,
      workspaceDirectory: join(
        this.config.workspaceRoot,
        this.config.profileDirectoryKey ?? call.ownerId,
        call.sessionId
      ),
      provenance: 'external-agent-reported',
      memoryWrite: 'not-performed'
    };
  }
  async close(): Promise<void> {
    this.closed = true;
    this.stop.abort();
    await Promise.allSettled([...this.jobs]);
  }
}
