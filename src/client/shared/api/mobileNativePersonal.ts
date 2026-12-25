import type {
  MobileNativeBridge,
  MobileNativeOperation
} from '@keeco/contracts/mobile-native-bridge';
export async function mobileNativePersonalResponse(
  bridge: MobileNativeBridge,
  method: string,
  path: string,
  query: URLSearchParams,
  signal?: AbortSignal
): Promise<Response | null> {
  let operation: MobileNativeOperation | undefined,
    payload: unknown = {};
  if (path === '/api/v1/notifications' && method === 'GET') {
    operation = 'notification.list';
    payload = { limit: Number(query.get('limit') ?? 20) };
  }
  const read = /^\/api\/v1\/notifications\/([^/]+)\/read$/.exec(path);
  if (read && method === 'POST') {
    operation = 'notification.read';
    payload = { id: read[1] };
  }
  if (!operation) return null;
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
