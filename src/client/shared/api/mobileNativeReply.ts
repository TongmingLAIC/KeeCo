const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The HTTP status and body of a trusted entry's settlement: a refusal crosses
 * as `{ ok: false, status, code, message, reason? }`, a success with a status other
 * than 200 as `{ ok: true, status, body }`, and any other success is the body.
 */
export function mobileNativeReply(result: unknown): { status: number; body: unknown } {
  if (isObject(result) && result['ok'] === false)
    return {
      status: typeof result['status'] === 'number' ? result['status'] : 409,
      body: {
        error: {
          code: typeof result['code'] === 'string' ? result['code'] : 'session_refused',
          message: typeof result['message'] === 'string' ? result['message'] : '暂时无法完成操作。',
          ...(typeof result['reason'] === 'string' ? { reason: result['reason'] } : {})
        }
      }
    };
  if (
    isObject(result) &&
    result['ok'] === true &&
    typeof result['status'] === 'number' &&
    'body' in result &&
    Object.keys(result).length === 3
  )
    return { status: result['status'], body: result['body'] };
  return { status: 200, body: result };
}
