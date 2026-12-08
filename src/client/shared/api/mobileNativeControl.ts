import {
  mobileControlPayloads,
  mobileCapabilityPayloads,
  mobileMemoryPayloads,
  type MobileNativeBridge
} from '@keeco/contracts/mobile-native-bridge';

import { mobileNativeReply } from './mobileNativeReply';

/** What every host answers when a command body does not satisfy the route. */
const invalidInput: Partial<Record<string, { code: string; message: string }>> = {
  'run.approval.decide': {
    code: 'INVALID_APPROVAL',
    message: 'A decision and exact request digest are required'
  },
  'run.approval.mode.set': { code: 'INVALID_APPROVAL_MODE', message: '权限设置不合法' },
  'decision.answer': { code: 'decision_invalid_request', message: '请选择当前决策提供的选项。' },
  ...Object.fromEntries(
    Object.keys(mobileMemoryPayloads)
      .filter((operation) => operation !== 'memory.call')
      .map((operation) => [operation, { code: 'memory_invalid', message: '请检查记忆内容。' }])
  )
};

const payloadSchemas = {
  ...mobileControlPayloads,
  ...mobileCapabilityPayloads,
  ...mobileMemoryPayloads
};

/** Keep the shared permission/decision cards on their existing HTTP contract. */
export async function mobileNativeControlResponse(
  bridge: MobileNativeBridge,
  method: string,
  path: string,
  body: unknown,
  signal?: AbortSignal,
  query?: URLSearchParams
): Promise<Response | null> {
  type Operation = keyof typeof payloadSchemas;
  let operation: Operation | undefined;
  let payload: Record<string, unknown> = {};
  const object =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const session = /^\/api\/v1\/sessions\/([^/]+)\/human-decisions(?:\/([^/]+)\/answer)?$/u.exec(
    path
  );
  const mode = /^\/api\/v1\/runs\/([^/]+)\/approval-mode$/u.exec(path);
  const approval = /^\/api\/v1\/runs\/([^/]+)\/approvals(?:\/([^/]+))?$/u.exec(path);
  const permission = /^\/api\/v1\/genui\/runs\/([^/]+)\/permissions\/([^/]+)$/u.exec(path);
  const projectMemory = /^\/api\/v1\/projects\/([^/]+)\/memory$/u.exec(path);
  const memoryCall = /^\/api\/v1\/sessions\/([^/]+)\/memory-calls\/([^/]+)$/u.exec(path);
  const json = (status: number, result: unknown) =>
    new Response(JSON.stringify(result), {
      status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
    });
  if (
    (method === 'POST' &&
      /^\/api\/v1\/account\/(?:capability-settings(?:\/(?:mode|batch))?|capability-authorizations(?:\/[^/]+\/revoke)?)$/u.test(
        path
      )) ||
    (method === 'GET' && /^\/api\/v1\/account\/capability-authorizations$/u.test(path)) ||
    (method === 'GET' &&
      /^\/api\/v1\/runs\/[^/]+\/approvals\/[^/]+\/persistent-offer$/u.test(path)) ||
    (method === 'POST' && /^\/api\/v1\/runs\/[^/]+\/approvals\/[^/]+\/remember$/u.test(path))
  )
    return json(410, { error: { code: 'capability_settings_retired' } });
  if (projectMemory && (method === 'GET' || method === 'POST')) {
    operation = method === 'GET' ? 'memory.document.get' : 'memory.document.save';
    const scope = { kind: 'project', id: decodeURIComponent(projectMemory[1]!) };
    payload = method === 'GET' ? scope : { ...object, scope };
  } else if (path === '/api/v1/memory/recall-preview' && method === 'POST') {
    operation = 'memory.recall.preview';
    payload = object;
  } else if (
    method === 'GET' &&
    (path === '/api/v1/memory/document/history/index' ||
      path === '/api/v1/memory/document/history/version')
  ) {
    operation = 'memory.document.history';
    payload = { kind: query?.get('kind'), id: query?.get('id') };
    if (path.endsWith('/index')) {
      payload['view'] = 'index';
      for (const field of ['beforeRevision', 'limit']) {
        const value = query?.get(field);
        if (value !== null && value !== undefined) payload[field] = Number(value);
      }
    } else {
      payload['view'] = 'version';
      payload['revision'] = Number(query?.get('revision'));
    }
  } else if (path === '/api/v1/memory/scopes' && method === 'GET') {
    operation = 'memory.scopes';
  } else if (
    (path === '/api/v1/memory/document' || path === '/api/v1/memory/document/history') &&
    method === 'GET'
  ) {
    operation = path.endsWith('/history') ? 'memory.document.history' : 'memory.document.get';
    payload = { kind: query?.get('kind'), id: query?.get('id') };
  } else if (path === '/api/v1/memory/document' && method === 'POST') {
    operation = 'memory.document.save';
    payload = object;
  } else if (path === '/api/v1/memory/records/forget' && method === 'POST') {
    operation = 'memory.document.forget';
    payload = object;
  } else if (memoryCall && method === 'GET') {
    operation = 'memory.call';
    payload = {
      sessionId: decodeURIComponent(memoryCall[1]!),
      itemId: decodeURIComponent(memoryCall[2]!)
    };
  } else if (path === '/api/v1/account/permission-activity' && method === 'GET') {
    operation = 'permission.activity.list';
    const executorKey = query?.get('executorKey');
    const scope = query?.get('scope');
    payload = { ...(executorKey ? { executorKey } : {}), ...(scope ? { scope } : {}) };
  } else if (session) {
    payload = { ...(method === 'POST' ? object : {}), sessionId: decodeURIComponent(session[1]!) };
    if (session[2] && method === 'POST') {
      operation = 'decision.answer';
      payload.decisionId = decodeURIComponent(session[2]);
    } else if (!session[2] && method === 'GET') operation = 'decision.list';
  } else if (mode && (method === 'GET' || method === 'POST')) {
    operation = method === 'GET' ? 'run.approval.mode.get' : 'run.approval.mode.set';
    payload = { ...(method === 'POST' ? object : {}), runId: decodeURIComponent(mode[1]!) };
  } else if (approval && !approval[2] && method === 'GET') {
    operation = 'run.approvals';
    payload = { runId: decodeURIComponent(approval[1]!) };
  } else if ((permission || approval?.[2]) && method === 'POST') {
    const match = permission ?? approval!;
    operation = 'run.approval.decide';
    payload = {
      ...object,
      runId: decodeURIComponent(match[1]!),
      callId: decodeURIComponent(match[2]!)
    };
  } else if (
    (method === 'GET' || method === 'POST') &&
    /^\/api\/v1\/runs\/[^/]+\/approvals\/[^/]+\/task-authorization$/u.test(path)
  ) {
    // This host implements single-call approval, with no durable permission offer owner.
    return json(404, { error: { code: 'NOT_FOUND' } });
  }
  if (!operation) return null;
  const valid = payloadSchemas[operation].safeParse(payload);
  if (!valid.success)
    return json(400, {
      error: invalidInput[operation] ?? {
        code: 'invalid_request',
        message: '请求内容无效，请刷新后重试。'
      }
    });
  try {
    const result = await bridge.request(operation, valid.data, signal ? { signal } : {});
    if (!result || typeof result !== 'object') throw new Error('control_invalid_response');
    const reply = mobileNativeReply(result);
    if (reply.status === 200 && projectMemory && method === 'GET') {
      const { private: _private, ...document } = reply.body as Record<string, unknown>;
      return json(200, document);
    }
    return json(reply.status, reply.body);
  } catch (error) {
    if (signal?.aborted) throw error;
    return json(503, {
      error: { code: 'control_unavailable', message: '暂时无法读取或更新，请重试。' }
    });
  }
}
