import { setTimeout as delay } from 'node:timers/promises';
import { DesktopAgentRpc, record } from './desktop-rpc.js';

export type DesktopProvider =
  'zcode' | 'workbuddy' | import('./native-acp-config.js').NativeAcpProvider;
export interface DesktopPermissionRequest {
  requestId: string;
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}
export interface DesktopProtocol {
  requestPermission?(params: Record<string, unknown>): Promise<unknown>;
  prepare(): Promise<string | null>;
  execute(
    prompt: string,
    messageId: string,
    dispatched: (taskId: string, contextId: string) => Promise<void>
  ): Promise<{ state: 'completed' | 'failed' | 'interrupted'; output: string }>;
  cancel(): Promise<boolean>;
}
const text = (value: unknown) => (typeof value === 'string' ? value : '');
export function desktopProtocol(
  provider: DesktopProvider,
  rpc: DesktopAgentRpc,
  input: {
    cwd: string;
    onActivity?: (event: import('./agent-presentation.js').PresentationEvent) => void;
    model: string;
    signal: AbortSignal;
    timeoutMs: number;
    writable?: boolean;
    requestPermission?: (request: DesktopPermissionRequest) => Promise<boolean>;
  }
): DesktopProtocol {
  let sessionId = '',
    taskId = '';
  if (provider === 'workbuddy') {
    const states = new Set([
      'TASK_STATE_COMPLETED',
      'TASK_STATE_FAILED',
      'TASK_STATE_CANCELED',
      'TASK_STATE_REJECTED'
    ]);
    return {
      async prepare() {
        const reply = record(await rpc.request('ListTasks', {}, 30_000));
        if (reply.tasks !== undefined && !Array.isArray(reply.tasks))
          throw new Error('external_agent_a2a_version_unsupported');
        return null;
      },
      async execute(prompt, messageId, dispatched) {
        let task = record(
          record(
            await rpc.request(
              'SendMessage',
              {
                message: { messageId, role: 'ROLE_USER', parts: [{ text: prompt }] },
                configuration: { returnImmediately: true }
              },
              input.timeoutMs
            )
          ).task
        );
        taskId = text(task.id);
        sessionId = text(task.contextId);
        if (!taskId || !sessionId) throw new Error('external_agent_a2a_task_required');
        await dispatched(taskId, sessionId);
        for (;;) {
          input.signal.throwIfAborted();
          input.onActivity?.({ protocol: 'a2a', value: task });
          const state = text(record(task.status).state);
          if (states.has(state)) {
            const artifacts = Array.isArray(task.artifacts) ? task.artifacts : [];
            const output = artifacts
              .flatMap((artifact) => {
                const parts = record(artifact).parts;
                return Array.isArray(parts) ? parts.map((part) => text(record(part).text)) : [];
              })
              .join('\n');
            if (Buffer.byteLength(output) > 1024 * 1024)
              throw new Error('external_agent_output_limit');
            return {
              state:
                state === 'TASK_STATE_COMPLETED'
                  ? 'completed'
                  : state === 'TASK_STATE_CANCELED'
                    ? 'interrupted'
                    : 'failed',
              output
            };
          }
          if (state === 'TASK_STATE_INPUT_REQUIRED' || state === 'TASK_STATE_AUTH_REQUIRED') {
            const message = record(record(task.status).message);
            const parts = Array.isArray(message.parts) ? message.parts : [];
            const part = parts.length === 1 ? record(parts[0]) : {};
            const metadata = record(part.metadata);
            const data = record(part.data);
            if (
              state === 'TASK_STATE_INPUT_REQUIRED' &&
              message.taskId === taskId &&
              message.contextId === sessionId &&
              metadata.codebuddy_type === 'tool_permission' &&
              metadata.codebuddy_version === '1.0' &&
              typeof data.toolCallId === 'string' &&
              data.toolCallId.length > 0 &&
              data.toolCallId.length < 512 &&
              typeof data.toolName === 'string'
            ) {
              const options = Array.isArray(data.options) ? data.options.map(record) : [];
              const allow = options.find((option) => option.kind === 'allow_once');
              const deny = options.find((option) => option.kind === 'reject_once');
              if (!deny || typeof deny.optionId !== 'string')
                throw new Error('external_agent_permission_contract_invalid');
              const approved =
                !!input.writable &&
                !!allow &&
                typeof allow.optionId === 'string' &&
                (await input.requestPermission?.({
                  requestId: text(message.messageId),
                  toolCallId: data.toolCallId,
                  toolName: data.toolName,
                  input: record(data.input)
                })) === true;
              input.signal.throwIfAborted();
              task = record(
                record(
                  await rpc.request(
                    'SendMessage',
                    {
                      message: {
                        messageId: `${messageId}:permission:${data.toolCallId}`,
                        role: 'ROLE_USER',
                        taskId,
                        contextId: sessionId,
                        parts: [
                          {
                            data: {
                              toolCallId: data.toolCallId,
                              optionId: approved ? allow!.optionId : deny.optionId
                            },
                            metadata: {
                              codebuddy_type: 'tool_permission_response',
                              codebuddy_version: '1.0'
                            }
                          }
                        ]
                      },
                      configuration: { returnImmediately: true }
                    },
                    input.timeoutMs
                  )
                ).task
              );
              if (task.id !== taskId || task.contextId !== sessionId)
                throw new Error('external_agent_task_mismatch');
              continue;
            }
            const result = record(await rpc.request('CancelTask', { id: taskId }));
            if (
              result.id !== taskId ||
              result.contextId !== sessionId ||
              text(record(result.status).state) !== 'TASK_STATE_CANCELED'
            )
              throw new Error('external_agent_cancellation_unconfirmed');
            return {
              state: 'interrupted',
              output: '外部智能体请求额外输入或授权；本次任务已取消。'
            };
          }
          if (!['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING'].includes(state))
            throw new Error('external_agent_a2a_state_unsupported');
          await delay(250, undefined, { signal: input.signal });
          task = record(await rpc.request('GetTask', { id: taskId }));
          if (task.id !== taskId || task.contextId !== sessionId)
            throw new Error('external_agent_task_mismatch');
        }
      },
      async cancel() {
        if (!taskId) return false;
        const task = record(await rpc.request('CancelTask', { id: taskId }, 1000));
        return (
          task.id === taskId &&
          task.contextId === sessionId &&
          record(task.status).state === 'TASK_STATE_CANCELED'
        );
      }
    };
  }
  const selection = {
    providerId: 'keeco',
    modelId: input.model,
    options: { reasoningLevel: 'disabled' }
  };
  return {
    async requestPermission(params) {
      if (
        !input.writable ||
        !sessionId ||
        params.sessionId !== sessionId ||
        typeof params.requestId !== 'string' ||
        !params.requestId ||
        params.requestId.length > 512 ||
        typeof params.toolCallId !== 'string' ||
        !params.toolCallId ||
        params.toolCallId.length > 512 ||
        typeof params.toolName !== 'string'
      )
        return { decision: 'deny', reason: '需要 KeeCo 文件权限' };
      const options = Array.isArray(params.options) ? params.options.map(record) : [];
      if (
        !options.some(
          (option) =>
            record(option.response).decision === 'allow' &&
            !record(option.response).permissionUpdates
        )
      )
        return { decision: 'deny', reason: '一次性权限不可用' };
      const approved = await input.requestPermission?.({
        requestId: params.requestId,
        toolCallId: params.toolCallId,
        toolName: params.toolName,
        input: record(params.input)
      });
      return { decision: approved && !input.signal.aborted ? 'allow' : 'deny' };
    },
    async prepare() {
      await rpc.request('runtime/capabilities', {});
      const snapshot = record(
        await rpc.request(
          'session/create',
          {
            workspace: { workspacePath: input.cwd, workspaceKey: input.cwd },
            mode: 'build',
            model: selection,
            thoughtLevel: 'disabled',
            titleGenerationEnabled: false,
            mcpServers: [],
            // In this version toolAllowlist also preauthorizes matching tools.
            // Never put effectful tools there; expose them through the deny set.
            ...(!input.writable ? { toolAllowlist: ['Read', 'Glob', 'Grep', 'TodoWrite'] } : {}),
            toolDenylist: [
              'Bash',
              'Agent',
              'Task',
              'ApplyPatch',
              'NotebookEdit',
              'js',
              'AskUserQuestion',
              'CronCreate',
              'CronDelete',
              'CronList',
              'CronUpdate',
              'EnterPlanMode',
              'ExitPlanMode',
              'Skill',
              'TaskOutput',
              'TaskStop',
              'TodoRead',
              'WebFetch',
              'WebSearch',
              'SendMessage',
              'ReadSessionContext',
              'ReplyToChannel',
              ...(!input.writable ? ['Write', 'Edit'] : [])
            ],
            dynamicWorkflowEnabled: false,
            offPeakToolEnabled: false
          },
          30_000
        )
      );
      if (
        record(snapshot.protocol).name !== 'ZCode Protocol' ||
        record(snapshot.protocol).version !== 1 ||
        record(record(snapshot.settings).permission).mode !== 'build'
      )
        throw new Error('external_agent_zcode_version_unsupported');
      sessionId = text(record(snapshot.session).sessionId);
      if (!sessionId) throw new Error('external_agent_session_required');
      await rpc.request('session/setMode', { sessionId, mode: 'build' });
      await rpc.request('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' });
      return sessionId;
    },
    async execute(prompt, _messageId, dispatched) {
      await dispatched('', sessionId);
      let observedTurn = '';
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          rpc.notifications.delete(listener);
          input.signal.removeEventListener('abort', abort);
        };
        const abort = () => {
          cleanup();
          reject(new Error('external_agent_execution_aborted'));
        };
        const timer = setTimeout(abort, input.timeoutMs);
        void rpc.ended.then(abort);
        const listener = (method: string, params: Record<string, unknown>) => {
          if (method !== 'session/event' || params.sessionId !== sessionId) return;
          const eventTurn = text(params.turnId);
          if (observedTurn && eventTurn && eventTurn !== observedTurn) return;
          if (eventTurn) observedTurn = eventTurn;
          try {
            input.onActivity?.({ protocol: 'zcode', value: params });
          } catch (error) {
            cleanup();
            reject(error);
            return;
          }
          if (!['turn.completed', 'turn.failed', 'turn.interrupted'].includes(text(params.type)))
            return;
          const payload = record(params.payload);
          const output = params.type === 'turn.completed' ? text(payload.response) : '';
          cleanup();
          if (Buffer.byteLength(output) > 1024 * 1024)
            reject(new Error('external_agent_output_limit'));
          else
            void dispatched(text(params.turnId), sessionId).then(
              () =>
                resolve({
                  state:
                    params.type === 'turn.completed'
                      ? 'completed'
                      : params.type === 'turn.interrupted'
                        ? 'interrupted'
                        : 'failed',
                  output
                }),
              reject
            );
        };
        rpc.notifications.add(listener);
        input.signal.addEventListener('abort', abort, { once: true });
        if (input.signal.aborted) {
          abort();
          return;
        }
        void rpc
          .request('session/send', {
            sessionId,
            content: prompt
          })
          .then(
            (reply) => {
              if (record(reply).accepted !== true) {
                cleanup();
                reject(new Error('external_agent_task_not_accepted'));
              }
            },
            (error: Error) => {
              cleanup();
              reject(error);
            }
          );
      });
    },
    async cancel() {
      if (!sessionId) return false;
      await rpc.request('session/stop', { sessionId }, 1000);
      return false;
    }
  };
}
