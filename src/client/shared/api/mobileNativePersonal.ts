import {
  mobilePersonalPayloads,
  type MobileNativeBridge,
  type MobileNativeOperation
} from '@keeco/contracts/mobile-native-bridge';
export async function mobileNativePersonalResponse(
  bridge: MobileNativeBridge,
  method: string,
  path: string,
  query: URLSearchParams,
  body: unknown,
  signal?: AbortSignal
): Promise<Response | null> {
  let operation: MobileNativeOperation | undefined,
    payload: unknown = {};
  const data = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const contact = /^\/api\/v1\/personal-contacts(?:\/([^/]+)(\/remove)?)?$/.exec(path);
  if (contact) {
    operation =
      method === 'GET' && !contact[1]
        ? 'contact.list'
        : method === 'POST'
          ? contact[2]
            ? 'contact.delete'
            : contact[1]
              ? 'contact.update'
              : 'contact.create'
          : undefined;
    payload =
      method === 'GET'
        ? Object.fromEntries(query)
        : { ...data, ...(contact[1] ? { id: contact[1] } : {}) };
  }
  if (path === '/api/v1/meeting-agenda' && method === 'GET') {
    operation = 'agenda.snapshot';
    payload = Object.fromEntries(query);
  }
  if (path === '/api/v1/meeting-agenda/due' && method === 'GET') operation = 'agenda.due';
  if (path === '/api/v1/meeting-agenda/capability' && method === 'GET')
    operation = 'agenda.capabilities';
  if (path === '/api/v1/meeting-agenda' && method === 'POST') {
    if (data.action === 'create-personal-event') {
      operation = 'agenda.create';
      payload = { commandKey: data.commandKey, event: data.event };
    }
    if (data.action === 'dismiss') {
      operation = 'agenda.dismiss';
      payload = { eventId: data.eventId, until: data.until };
    }
    if (data.action === 'mutate-event') {
      operation = 'agenda.mutate';
      payload = { sourceId: data.sourceId, eventId: data.eventId, mutation: data.mutation };
    }
  }
  if (path === '/api/v1/notifications' && method === 'GET') {
    operation = 'notification.list';
    payload = { limit: Number(query.get('limit') ?? 20) };
  }
  const read = /^\/api\/v1\/notifications\/([^/]+)\/read$/.exec(path);
  if (read && method === 'POST') {
    operation = 'notification.read';
    payload = { id: read[1] };
  }
  if (path === '/api/v1/account/resources/todos' && method === 'POST') {
    operation = 'account.todos';
    payload = body;
  }
  if (!operation) return null;
  if (
    operation.startsWith('agenda.') &&
    !mobilePersonalPayloads[operation as keyof typeof mobilePersonalPayloads].safeParse(payload)
      .success
  )
    return new Response(
      JSON.stringify({ error: { code: 'agenda_request_failed', message: '日程操作参数无效。' } }),
      { status: 400, headers: { 'content-type': 'application/json' } }
    );
  try {
    const result = await bridge.request(operation, payload as Record<string, unknown>, { signal });
    const failure =
      result &&
      typeof result === 'object' &&
      'ok' in result &&
      result.ok === false &&
      'status' in result &&
      'code' in result &&
      'message' in result
        ? (result as { status: number; code: string; message: string })
        : null;
    return new Response(
      JSON.stringify(
        failure ? { error: { code: failure.code, message: failure.message } } : result
      ),
      {
        status: failure?.status ?? 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' }
      }
    );
  } catch {
    signal?.throwIfAborted();
    return new Response(
      JSON.stringify({
        error: { code: 'personal_native_unavailable', message: '本机应用暂不可用，请重试。' }
      }),
      { status: 503, headers: { 'content-type': 'application/json' } }
    );
  }
}
