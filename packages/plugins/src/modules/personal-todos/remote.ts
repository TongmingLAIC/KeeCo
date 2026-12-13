import { mobileAccountTodoSchema } from '@keeco/contracts';
import type { AccountConnections, OutboundCredentialPort } from '@keeco/identity/portable';
/** Fixed account-resource operation. No arbitrary origin, URL, account assertion or credential reaches the renderer. */
export async function requestAccountTodos(
  deps: {
    links: Pick<AccountConnections, 'list'>;
    credentials: Pick<OutboundCredentialPort, 'outboundCredentialOf'>;
    owner: () => Promise<string | null>;
    fetchImpl?: typeof fetch;
  },
  raw: unknown
) {
  const p = mobileAccountTodoSchema.parse(raw),
    ownerId = await deps.owner();
  const fail = (status: number, message: string) => ({
    ok: false as const,
    status,
    code: 'account_todo_unavailable',
    message
  });
  if (!ownerId) return fail(401, '本机身份暂不可用。');
  const link = (await deps.links.list(ownerId)).find(
    (l) => l.id === p.connectionId && l.ownerId === ownerId && l.state === 'connected'
  );
  if (!link || !link.deviceId) return fail(403, '请选择有效的账号连接。');
  const credential = await deps.credentials.outboundCredentialOf(link.targetScope);
  let origin: string;
  try {
    const url = new URL(link.baseUrl);
    if (
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    )
      throw new Error();
    origin = url.origin;
  } catch {
    return fail(403, '账号连接地址不可用。');
  }
  if (
    credential?.kind !== 'ok' ||
    credential.accountLink?.linkId !== link.id ||
    credential.accountLink.accountId !== link.accountId ||
    credential.accountLink.deviceId !== link.deviceId ||
    new URL(credential.baseUrl).origin !== origin ||
    link.targetScope !==
      (link.instanceId
        ? `cloud:${link.instanceId}:${credential.targetTenantId}`
        : `cloud:${credential.targetTenantId}`)
  )
    return fail(403, '账号连接授权已失效。');
  const stillCurrent = async () => {
    const current = await deps.credentials.outboundCredentialOf(link.targetScope);
    return (
      (await deps.owner()) === ownerId &&
      (await deps.links.list(ownerId)).some((l) => JSON.stringify(l) === JSON.stringify(link)) &&
      current?.kind === 'ok' &&
      current.deviceKey === credential.deviceKey &&
      current.baseUrl === credential.baseUrl &&
      current.targetTenantId === credential.targetTenantId &&
      JSON.stringify(current.accountLink) === JSON.stringify(credential.accountLink)
    );
  };
  if (!(await stillCurrent())) return fail(403, '账号连接已变化。');
  try {
    const response = await (deps.fetchImpl ?? fetch)(origin + '/api/v1/device-resources/todos', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + credential.deviceKey
      },
      body: JSON.stringify(p.input)
    });
    const text = await response.text();
    if (text.length > 2000000) throw new Error('response_too_large');
    if (!(await stillCurrent())) return fail(409, '账号连接已停止。操作结果请在原账号核对。');
    if (!response.ok) {
      const error = JSON.parse(text)?.error;
      return fail(
        response.status >= 500 ? 503 : response.status,
        typeof error?.message === 'string' ? error.message.slice(0, 500) : '账号待办暂不可用。'
      );
    }
    return JSON.parse(text) as unknown;
  } catch {
    return fail(503, '暂未收到账号待办的结果，请保留原请求重试。');
  }
}
