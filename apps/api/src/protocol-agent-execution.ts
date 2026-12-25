import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import { isRegisteredAgent } from '@keeco/contracts';
import {
  executionValueDigest,
  toolUserArguments,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime';
import type { BuiltinToolContribution } from '@keeco/plugins/catalog';
import type {
  ExternalAgentStore,
  ExternalAgentAuthority
} from '@keeco/plugins/composition/libraries/external-protocol';
import {
  AcpClientRole,
  InMemoryAcpProtocolStore,
  executionPrincipalFromTransport,
  isolatedStdioAcpHost,
  type AcpTransportPrincipal
} from '@keeco/protocol-acp';
import { sendRegisteredAgentMessage } from '@keeco/protocol-a2a';
import type { ProtocolAgentRegistry, RegisteredAgent } from './protocol-agent-registry.js';

async function runAcp(
  agent: RegisteredAgent,
  cwd: string,
  principal: AcpTransportPrincipal,
  turnKey: string,
  prompt: string,
  signal: AbortSignal,
  authorize: () => Promise<void>,
  thread: string | null,
  bindThread: (id: string) => Promise<void>
) {
  const config = agent.config;
  if (config.protocol !== 'ACP') throw new Error('acp_configuration_required');
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const peer = {
    peerId: agent.id,
    name: agent.name,
    command: config.executable,
    args: config.args,
    cwd,
    trust: 'untrusted' as const,
    isolation: { workspaceRoot: cwd, executableSha256: config.sha256 }
  };
  const role = new AcpClientRole({
    registry: { get: async (id) => (id === peer.peerId ? peer : null), list: async () => [peer] },
    authorization: {
      authenticate: async () => principal,
      executionPrincipalOf: executionPrincipalFromTransport,
      async authorize(_actor, operation) {
        if (operation.kind !== 'outbound-cancel') {
          signal.throwIfAborted();
          await authorize();
        }
        return { allowed: true };
      }
    },
    protocolStore: new InMemoryAcpProtocolStore(),
    host: isolatedStdioAcpHost(),
    permissions: { decide: async () => ({ outcome: 'cancelled' }) },
    config: {
      clientInfo: { name: 'KeeCo', version: '1.0.0' },
      initializeTimeoutMs: 15000,
      requestTimeoutMs: 180000,
      maxOutputBytes: 1024 * 1024
    }
  });
  const abort = () => {
    void role.close().catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    const connection = await role.connect({ peerId: agent.id, principal });
    const session = thread
      ? await connection.loadSession(cwd, thread)
      : await connection.newSession(cwd);
    if (connection.supportsSessionLoad) await bindThread(session.sessionId);
    const turn = await connection.beginTurn({
      sessionId: session.sessionId,
      turnKey,
      promptText: prompt,
      cancellationSignal: signal
    });
    const drain = async () => {
      while (!(await turn.updates()).done) {
        /* Output is collected by the ACP role. */
      }
    };
    const draining = drain();
    void draining.catch(() => {});
    const result = await turn.result;
    await role.close();
    await draining;
    if (result.stopReason !== 'end_turn') throw new Error('acp_turn_incomplete');
    return result.outputText;
  } finally {
    signal.removeEventListener('abort', abort);
    await role.close();
  }
}

type DispatchStore = Pick<
  RunStore,
  'getRun' | 'listCalls' | 'getAttempt' | 'revalidateSessionRun' | 'readNativeToolDispatch'
>;
type Dispatch = NonNullable<Parameters<BuiltinToolContribution['run']>[3]>;
const capability = 'external.registered.run';

async function matchesDispatch(
  runs: DispatchStore,
  run: RunRecord,
  args: Record<string, unknown>,
  dispatch: Dispatch
) {
  const native = dispatch.native;
  if (native) {
    if (
      native.runId !== run.id ||
      native.callId !== 'tool:' + dispatch.callId ||
      native.bindingDigest !== run.binding?.closureDigest ||
      native.generation !== run.leaseGeneration
    )
      return false;
    const receipt = await runs.readNativeToolDispatch(native);
    return (
      receipt?.capabilityId === capability &&
      executionValueDigest(receipt.arguments) === executionValueDigest(args)
    );
  }
  // A direct (model-free) Run is dispatched through the Run/Call/Attempt ledger.
  if (run.executionKind === 'harness' || !dispatch.attemptId) return false;
  const attempt = await runs.getAttempt(dispatch.attemptId);
  if (
    attempt?.status !== 'in-flight' ||
    attempt.runId !== run.id ||
    attempt.callId !== dispatch.callId ||
    attempt.generation !== run.leaseGeneration
  )
    return false;
  const call = (await runs.listCalls(run.id, ['dispatched'])).find(
    (entry) => entry.id === dispatch.callId
  );
  return (
    call?.capabilityId === capability &&
    call.generation === run.leaseGeneration &&
    executionValueDigest(toolUserArguments(call.input)) === executionValueDigest(args)
  );
}

export function protocolAgentRunTool(options: {
  registry: ProtocolAgentRegistry;
  workspaceRoot: string;
  fetch: typeof fetch;
  store: ExternalAgentStore;
  authority: Pick<ExternalAgentAuthority, 'authorize'>;
  runs: DispatchStore;
}): BuiltinToolContribution {
  return {
    id: capability,
    description: '向当前会话选定的协议智能体发送文本任务。',
    schema: z.strictObject({ prompt: z.string().min(1) }),
    sideEffect: 'external-unknown',
    executionTimeoutMs: 190000,
    async run(args, run, signal, dispatch) {
      const selection = run.input.sessionContext?.externalAgent;
      const sessionId = run.input.sessionContext?.sessionId;
      const principal = run.input.principal;
      if (
        !selection ||
        !isRegisteredAgent(selection) ||
        !sessionId ||
        principal?.subject.kind !== 'user' ||
        !dispatch ||
        args.prompt !== run.input.prompt
      )
        throw new Error('external_agent_selection_mismatch');
      const peerId = selection.slice('registered:'.length);
      const authorize = async () => {
        const current = await options.runs.getRun(run.id);
        if (
          !current?.binding ||
          current.status !== 'running' ||
          current.barrier.active ||
          current.tenantId !== run.tenantId ||
          current.workspaceId !== run.workspaceId ||
          current.input.sessionContext?.externalAgent !== selection ||
          current.binding.closureDigest !== run.binding?.closureDigest ||
          current.leaseGeneration !== run.leaseGeneration ||
          !(await matchesDispatch(options.runs, current, args, dispatch)) ||
          !(await options.runs.revalidateSessionRun?.(run.id))?.ok
        )
          throw new Error('external_agent_authorization_revoked');
        return options.authority.authorize(current, capability, args, dispatch.callId);
      };
      const ownerId = await authorize();
      const scope = { tenantId: run.tenantId, ownerId };
      const agent = await options.registry.get(scope, peerId);
      const store = options.store.forProvider(selection);
      return store.coordinate(JSON.stringify([ownerId, sessionId, peerId]), async () => {
        const callId = `selected:${run.id}`;
        const previous = await store.find(run.id, callId);
        if (previous) {
          if (
            previous.state === 'completed' &&
            previous.ownerId === ownerId &&
            previous.output !== null
          )
            return { state: 'completed', output: previous.output };
          throw new Error('external_agent_result_unconfirmed');
        }
        const call = newEntityId();
        const prompt = run.input.prompt;
        const digest = createHash('sha256').update(prompt).digest('hex');
        await store.insert({
          id: call,
          ownerId,
          sessionId,
          runId: run.id,
          callId,
          digest,
          binding: peerId,
          state: 'prepared',
          threadId: null,
          turnId: null,
          output: null
        });
        const revoked = new AbortController();
        const active = AbortSignal.any([
          revoked.signal,
          AbortSignal.timeout(180000),
          ...(signal ? [signal] : [])
        ]);
        const validate = async () => {
          if ((await authorize()) !== ownerId) throw new Error('external_agent_account_changed');
          await options.registry.get(scope, peerId);
          active.throwIfAborted();
        };
        let checking = false;
        const timer = setInterval(() => {
          if (checking) return;
          checking = true;
          void validate()
            .catch(() => revoked.abort())
            .finally(() => {
              checking = false;
            });
        }, 1000);
        let dispatched = false;
        try {
          await validate();
          const thread = await store.thread(ownerId, sessionId, peerId);
          const bindThread = async (id: string) => {
            await validate();
            await store.bindThread(ownerId, sessionId, peerId, id);
            await store.update(call, { threadId: id });
          };
          await store.update(call, { state: 'dispatched' });
          dispatched = true;
          const output =
            agent.config.protocol === 'A2A'
              ? await sendRegisteredAgentMessage({
                  cardJson: agent.config.card,
                  cardUrl: agent.config.cardUrl,
                  fetch: options.fetch,
                  messageId: call,
                  contextId: thread,
                  onContext: bindThread,
                  prompt,
                  signal: active
                })
              : await runAcp(
                  agent,
                  join(
                    options.workspaceRoot,
                    agent.id,
                    createHash('sha256').update(sessionId).digest('hex')
                  ),
                  {
                    kind: 'user',
                    id: ownerId,
                    tenantId: run.tenantId,
                    workspaceId: run.workspaceId
                  },
                  call,
                  prompt,
                  active,
                  validate,
                  thread,
                  bindThread
                );
          await validate();
          await store.update(call, { state: 'completed', output });
          return { state: 'completed', output };
        } catch (error) {
          await store.update(call, { state: dispatched ? 'unknown' : 'failed' });
          throw new Error(
            agent.protocol === 'ACP'
              ? 'ACP 任务未完成，请检查启动参数和本机隔离环境。'
              : 'A2A 任务未完成，请检查服务连接和任务状态。',
            { cause: error }
          );
        } finally {
          clearInterval(timer);
        }
      });
    }
  };
}
