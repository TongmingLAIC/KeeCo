/** One admission controller for desktop and Session. Only server credentials name sends. */
import { parseLeadingSessionCommand } from '@keeco/contracts';
import { ApiError } from '@keeco/shared/api';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { productMeasurements } from '@keeco/shared/telemetry/product';
import { trackMonitorSubmission } from '@keeco/shared/telemetry/monitorDelivery';
import { sessionCapabilityRefusalText } from './executionFailure';

import {
  createSessionDraft,
  getSessionSubmissionStatus,
  submitSessionInput,
  type SessionSubmitInputRequest
} from './sessionApi';

import type { SessionSubmissionAccepted, SessionSubmissionStatus } from './types';

type Body = Omit<SessionSubmitInputRequest, 'submissionToken'>;

type PendingSubmission = {
  text: string;
  sessionId?: string;
  goalLaunch?: true;
  goalLaunchFailed?: true;
};

type Attempt = {
  body: string;
  token: string;
  unknownOutcome?: boolean;
  recoveredSessionId?: string;
  /** The server stored the objective but did not start the goal; the same credential retries the launch. */
  goalLaunchFailed?: true;
};

const GOAL_LAUNCH_COMMAND = [{ id: 'goal', command: '/goal', action: { type: 'goal' } }] as const;

/** The objective of a request as sent, or undefined for an ordinary turn. */
function goalObjective(text: string): string | undefined {
  const command = parseLeadingSessionCommand(text, GOAL_LAUNCH_COMMAND);
  if (command?.type !== 'goal' || command.control) return undefined;
  return command.argument || undefined;
}

const attempts = new Map<string, Attempt>();

const inFlight = new Set<string>();

const storageKey = (key: string) => `keeco.session.submission.${key}`;

export class AcceptedSessionSubmissionError extends Error {
  constructor(
    readonly sessionId: string,
    readonly acceptedText?: string
  ) {
    super('上一次内容已发送。打开会话查看结果，当前草稿已保留。');
  }
}
const defaultSubmissionApi = {
  createSessionDraft: (...args: Parameters<typeof createSessionDraft>) =>
    createSessionDraft(...args),
  getSessionSubmissionStatus: (...args: Parameters<typeof getSessionSubmissionStatus>) =>
    getSessionSubmissionStatus(...args),
  submitSessionInput: (...args: Parameters<typeof submitSessionInput>) =>
    submitSessionInput(...args)
};
export function createSessionSubmission(api = defaultSubmissionApi) {
  const { createSessionDraft, getSessionSubmissionStatus, submitSessionInput } = api;

  function readAttempt(key: string): Attempt | undefined {
    const cached = attempts.get(key);
    if (cached) return cached;
    try {
      const raw = window.sessionStorage.getItem(storageKey(key));
      if (!raw) return undefined;
      const saved: unknown = JSON.parse(raw);
      if (
        !saved ||
        typeof saved !== 'object' ||
        !('token' in saved) ||
        !('body' in saved) ||
        typeof saved.token !== 'string' ||
        saved.token.length < 16 ||
        saved.token.length > 200 ||
        typeof saved.body !== 'string' ||
        saved.body.length > 500_000
      )
        return undefined;
      const body: unknown = JSON.parse(saved.body);
      if (
        !body ||
        typeof body !== 'object' ||
        !('text' in body) ||
        typeof body.text !== 'string' ||
        !('kind' in body) ||
        !['advance', 'steer', 'queue', 'context'].includes(String(body.kind))
      )
        return undefined;
      const goalLaunchFailed = 'goalLaunchFailed' in saved && saved.goalLaunchFailed === true;
      // A confirmed receipt survives a reload; keep its session id so the
      // recovery link can acknowledge the exact result it just showed.
      const recoveredSessionId =
        'recoveredSessionId' in saved &&
        typeof saved.recoveredSessionId === 'string' &&
        saved.recoveredSessionId.length > 0 &&
        saved.recoveredSessionId.length <= 256
          ? saved.recoveredSessionId
          : undefined;
      const attempt: Attempt = {
        token: saved.token,
        body: saved.body,
        unknownOutcome: true,
        ...(recoveredSessionId ? { recoveredSessionId } : {}),
        ...(goalLaunchFailed ? { goalLaunchFailed: true as const } : {})
      };
      attempts.set(key, attempt);
      return attempt;
    } catch {
      return undefined;
    }
  }

  function saveAttempt(key: string, attempt: Attempt): void {
    attempts.set(key, attempt);
    try {
      window.sessionStorage.setItem(storageKey(key), JSON.stringify(attempt));
    } catch {
      /* in-memory retry remains available */
    }
  }

  function forgetAttempt(key: string): void {
    attempts.delete(key);
    try {
      window.sessionStorage.removeItem(storageKey(key));
    } catch {
      /* best effort */
    }
  }

  function pendingSessionSubmission(key: string): PendingSubmission | null {
    const attempt = readAttempt(key);
    if (!attempt) return null;
    try {
      const { text } = JSON.parse(attempt.body) as Body;
      const objective = goalObjective(text);
      if (objective === undefined)
        return attempt.recoveredSessionId
          ? { text, sessionId: attempt.recoveredSessionId }
          : { text };
      return {
        text: objective,
        goalLaunch: true,
        ...(attempt.goalLaunchFailed ? { goalLaunchFailed: true as const } : {})
      };
    } catch {
      return null;
    }
  }

  /** Explicit retry gesture reuses the original attachment versions and options. */
  async function retryPendingSessionSubmission(key: string): Promise<SessionSubmissionAccepted> {
    const attempt = readAttempt(key);
    if (!attempt) throw new Error('没有待确认的发送。');
    const body = JSON.parse(attempt.body) as Body & { applications?: unknown };
    if ('applications' in body) {
      // Older in-flight attempts may already have been accepted. Resolve that
      // receipt before migrating or discarding the original credential.
      const status = await submissionStatus(attempt.token, attempt);
      if (status.sessionId && status.status === 'accepted') {
        attempt.recoveredSessionId = status.sessionId;
        saveAttempt(key, attempt);
        throw new AcceptedSessionSubmissionError(status.sessionId, body.text);
      }
      if (!Array.isArray(body.applications) || body.applications.length) {
        if (['explicitly_not_accepted', 'not_accepted', 'not_found'].includes(status.status))
          forgetAttempt(key);
        throw new Error('原任务使用的应用已下线，请重新选择插件后发送。');
      }
      delete body.applications;
      body.plugins ??= [];
      attempt.body = JSON.stringify(body);
      saveAttempt(key, attempt);
    }
    return sendSessionInput(key, body);
  }

  async function recoverSessionSubmission(key: string): Promise<SessionSubmissionStatus | null> {
    const attempt = readAttempt(key);
    if (!attempt) return null;
    const status = await submissionStatus(attempt.token, attempt);
    if (readAttempt(key) !== attempt) return null;
    if (status.status === 'accepted' && status.sessionId) {
      attempt.recoveredSessionId = status.sessionId;
      saveAttempt(key, attempt);
    }
    return status;
  }

  /** Only acknowledge the exact server-confirmed result exposed by the recovery link. */
  function acknowledgeRecoveredSubmission(key: string, sessionId: string): void {
    if (readAttempt(key)?.recoveredSessionId === sessionId) forgetAttempt(key);
  }

  async function submissionStatus(
    token: string,
    attempt?: Attempt
  ): Promise<SessionSubmissionStatus> {
    let status: SessionSubmissionStatus;
    try {
      status = await getSessionSubmissionStatus(token);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return { status: 'not_found' };
      throw error;
    }
    if (status.status === 'accepted' && attempt) {
      try {
        if ((JSON.parse(attempt.body) as Body).kind === 'advance')
          productMeasurements.firstMessageAccepted();
      } catch {
        /* Invalid recovery metadata never becomes a telemetry sample. */
      }
    }
    return status;
  }

  async function admitInput(body: Body, attempt: Attempt): Promise<SessionSubmissionAccepted> {
    const startedAt = performance.now();
    const result = await submitSessionInput({ ...body, submissionToken: attempt.token });
    if (body.kind === 'advance' && !attempt.unknownOutcome)
      trackMonitorSubmission(result, startedAt);
    if (body.kind === 'advance') productMeasurements.firstMessageAccepted();
    return result;
  }

  function refusalCode(error: ApiError): string | undefined {
    const body = error.body;
    if (!body || typeof body !== 'object' || !('error' in body)) return undefined;
    const detail = body.error;
    if (!detail || typeof detail !== 'object' || !('code' in detail)) return undefined;
    // Session preflight wraps the execution authority's refusal. Only use its
    // reason to select known public copy; never display arbitrary diagnostics.
    if (detail.code === 'model_admission_refused' && 'message' in detail)
      return typeof detail.message === 'string' ? detail.message : undefined;
    return typeof detail.code === 'string' ? detail.code : undefined;
  }

  function presentSessionSubmissionError(error: unknown): string {
    if (error instanceof ApiError) {
      const capabilityRefusal = sessionCapabilityRefusalText(refusalCode(error));
      if (capabilityRefusal) return capabilityRefusal;
      if (refusalCode(error) === 'external_agent_authorization_required')
        return '所选本地智能体的执行授权未生效或已变更，请在智能体管理中检查。任务内容已保留。';
      if (refusalCode(error) === 'external_agent_login_required')
        return '所选本地智能体需要登录，请在智能体 → 本地智能体中检查连接并完成登录。任务内容已保留。';
      if (refusalCode(error) === 'native_project_directory_required')
        return '此项目需要单独授权访问本地文件夹，请在智能体管理中确认目录。任务内容已保留。';
      if (refusalCode(error) === 'native_session_resume_unavailable')
        return '无法继续这段原生会话，请在智能体管理中检查原智能体和原项目目录授权。任务内容已保留。';
      if (
        refusalCode(error) ===
        '当前外部执行器尚未验证问答或计划模式约束，请使用原生会话或选择执行。'
      )
        return '所选本地智能体暂不支持问答或计划模式，请将任务模式改为“执行”后重试。任务内容已保留。';
      if (refusalCode(error) === 'external_agent_not_ready')
        return '所选本地智能体当前不可用，请在智能体管理中检查连接。任务内容已保留。';
      if (refusalCode(error) === 'external_agent_selection_unavailable')
        return '当前入口不支持这次外部智能体选择。请在桌面端单独发送文本任务，任务内容已保留。';
      if (refusalCode(error) === 'document_selection_stale')
        return '文档已更新，请重新选择需要修改的内容。修改要求已保留。';
      if (refusalCode(error) === 'document_collaboration_unavailable')
        return '无法提交文档修改，请使用默认助手并确认文档工具可用。';
      if (refusalCode(error) === 'document_selection_not_authorized')
        return '这份文档已不可访问，请检查文件权限。修改要求已保留。';
      if (refusalCode(error) === 'steer_not_supported')
        return '当前执行流程无法在运行中接收补充。请改为下一轮发送，输入内容已保留。';
      if (refusalCode(error) === 'session_command_argument_required')
        return '请在命令后写下要处理的内容，例如“/plan 梳理登录流程”。';
      if (refusalCode(error) === 'session_command_client_required')
        return '此命令需要在输入框中发送才能执行。';
      if (refusalCode(error) === 'goal_launch_failed') return '任务内容已保存，但目标没有启动。';
      if (refusalCode(error) === 'goal_launch_refused')
        return '会话已暂停。请继续会话后再启动目标。';
      if (refusalCode(error) === 'session_command_incompatible_selection')
        return '目标请使用原生助手或智能体；文档修改选区和外部智能体请先单独发送。任务内容已保留。';
      if (
        ['model_parameters_invalid', 'model_parameter_profile_drift'].includes(
          refusalCode(error) ?? ''
        )
      )
        return '当前模型不支持这些执行参数，请检查模型设置后重试。输入内容已保留。';
      if (
        ['model_unavailable', 'no_default_model', 'model_not_found'].includes(
          refusalCode(error) ?? ''
        )
      )
        return '没有可用于本次会话的模型，请在输入框选择模型后重新发送。';
      if (refusalCode(error) === 'mobile_native_runtime_not_ready')
        return 'KeeCo 正在恢复本机会话，草稿已保留。';
      if (refusalCode(error) === 'mobile_session_prepare_failed')
        return interfaceCopy('未能连接本机服务，请重试。');
      if (refusalCode(error) === 'mobile_session_input_too_large')
        return interfaceCopy('消息过长，请分段发送。');
      if (refusalCode(error) === 'mobile_session_input_invalid')
        return interfaceCopy('请检查消息内容和所选项。');
      if (refusalCode(error) === 'mobile_native_transport_failed')
        return interfaceCopy('暂未确认送达，请重试');
      if (refusalCode(error) === 'model_not_authorized')
        return '当前模型无法用于这次请求，请检查模型权限或智能体的已发布配置后重试。';
      if (error.status === 401) return '本次请求未获授权，请检查所选资源的访问权限后重试。';
      if (error.status === 403) return '你暂无权限执行这次请求，请检查所选资源的访问权限。';
      return '发送失败，请稍后重试。';
    }
    return error instanceof Error ? error.message : '发送失败，请稍后重试。';
  }

  async function sendSessionInput(key: string, body: Body): Promise<SessionSubmissionAccepted> {
    if (inFlight.has(key)) throw new Error('上一次发送仍在进行，请稍候。');
    inFlight.add(key);
    try {
      const serialized = JSON.stringify(body);
      let previous = readAttempt(key);
      if (previous && previous.body !== serialized) {
        const status = await submissionStatus(previous.token, previous);
        if (status.status === 'accepted') {
          if (previous.goalLaunchFailed) {
            // The saved objective stays in the session; a launch the user moved past is not retried.
            forgetAttempt(key);
            previous = undefined;
          } else if (status.sessionId) {
            previous.recoveredSessionId = status.sessionId;
            saveAttempt(key, previous);
            throw new AcceptedSessionSubmissionError(
              status.sessionId,
              (JSON.parse(previous.body) as Body).text
            );
          } else {
            throw new Error('上一次内容已发送，正在等待会话凭据恢复，请稍后重试。');
          }
        } else if (
          !['explicitly_not_accepted', 'not_accepted', 'not_found'].includes(status.status)
        )
          throw new Error('上一次发送结果仍待确认，请保留原内容后重试。');
        if (previous) {
          forgetAttempt(key);
          previous = undefined;
        }
      }
      if (!previous) {
        const draft = await createSessionDraft(
          body.sessionId
            ? { sessionId: body.sessionId }
            : body.agentDebug
              ? { debugAgentId: body.agentDebug.agentId }
              : undefined
        );
        previous = { body: serialized, token: draft.submissionToken };
        saveAttempt(key, previous);
      }
      try {
        const result = await admitInput(body, previous);
        forgetAttempt(key);
        return result;
      } catch (error) {
        // A synchronous refusal on the first attempt is definitive. After a
        // lost response, however, even a later auth/validation refusal cannot
        // disprove the first attempt's acceptance.
        const refused =
          error instanceof ApiError &&
          ([400, 401, 403, 404, 422].includes(error.status) ||
            (error.status === 413 && refusalCode(error) === 'mobile_session_input_too_large') ||
            (error.status === 503 &&
              ['mobile_native_runtime_not_ready', 'mobile_session_prepare_failed'].includes(
                refusalCode(error) ?? ''
              )) ||
            (error.status === 409 &&
              ['target_settled', 'control_revision_conflict', 'session_not_writable'].includes(
                refusalCode(error) ?? ''
              )));
        if (refused && !previous.unknownOutcome) {
          forgetAttempt(key);
          throw error;
        }
        previous.unknownOutcome = true;
        if (error instanceof ApiError && refusalCode(error) === 'goal_launch_failed')
          previous.goalLaunchFailed = true;
        saveAttempt(key, previous);
        // A bridge deadline can arrive after the durable commit. Look up the
        // original credential without submitting the body a second time.
        if (
          error instanceof ApiError &&
          (error.status >= 500 || error.status === 408 || error.status === 0)
        ) {
          const status = await recoverSessionSubmission(key).catch(() => null);
          if (status?.status === 'accepted' && status.sessionId)
            throw new AcceptedSessionSubmissionError(status.sessionId, body.text);
        }
        // An expired *unconsumed* draft can be replaced; accepted-token replay
        // is resolved by the server before expiry. Other ambiguous outcomes keep it.
        if (error instanceof ApiError && error.status === 410) {
          const status = await submissionStatus(previous.token, previous);
          if (
            status.status !== 'accepted' &&
            ['explicitly_not_accepted', 'not_accepted', 'not_found'].includes(status.status)
          ) {
            const draft = await createSessionDraft(
              body.sessionId
                ? { sessionId: body.sessionId }
                : body.agentDebug
                  ? { debugAgentId: body.agentDebug.agentId }
                  : undefined
            );
            previous = {
              ...previous,
              body: serialized,
              token: draft.submissionToken,
              unknownOutcome: true
            };
            saveAttempt(key, previous);
            const result = await admitInput(body, previous);
            forgetAttempt(key);
            return result;
          }
        }
        // A 409 can mean the token was already consumed, and an auth failure
        // cannot prove non-acceptance. Never discard an ambiguous credential.
        if (
          error instanceof ApiError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408
        ) {
          try {
            const status = await submissionStatus(previous.token, previous);
            if (['explicitly_not_accepted', 'not_accepted', 'not_found'].includes(status.status))
              forgetAttempt(key);
          } catch {
            /* Preserve the original error and the retry credential. */
          }
        }
        throw error;
      }
    } finally {
      inFlight.delete(key);
    }
  }
  return {
    pendingSessionSubmission,
    retryPendingSessionSubmission,
    recoverSessionSubmission,
    acknowledgeRecoveredSubmission,
    presentSessionSubmissionError,
    sendSessionInput
  };
}
export const {
  pendingSessionSubmission,
  retryPendingSessionSubmission,
  recoverSessionSubmission,
  acknowledgeRecoveredSubmission,
  presentSessionSubmissionError,
  sendSessionInput
} = createSessionSubmission();
