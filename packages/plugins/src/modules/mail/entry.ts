import { isDeepStrictEqual } from 'node:util';
import type { HostNetworkResolver } from '@keeco/contracts';
import { definePlugin, type AccountHandle } from '@keeco/kernel-api';
import {
  AuthMethodError,
  ConnectorInvokeError,
  createPublicHttpsTransport
} from '@keeco/connections';
import type { MailLogin, MailRequest } from './imap.js';
import { inputs, loginSchema } from './inputs.js';
import { canonicalGraphScopes, mailOAuthHooks } from './oauth.js';

const label = ({ email, host }: MailLogin) => email + ' (' + host + ')';

function parseRequest(
  operation: string,
  input: unknown,
  login: MailLogin,
  enabledOperations: readonly string[]
): MailRequest {
  const mismatch = () =>
    new ConnectorInvokeError(
      'mail_account_mismatch',
      '所选邮箱与邮件不匹配，请重新选择邮箱并获取列表。'
    );
  switch (operation) {
    case 'list-inbox': {
      const { limit = 20, beforeUid, unreadOnly } = inputs[operation].parse(input);
      return {
        kind: 'list',
        limit,
        ...(beforeUid && { beforeUid }),
        ...(unreadOnly && { unreadOnly })
      };
    }
    case 'read-message': {
      const { mailbox, uid, uidValidity } = inputs[operation].parse(input);
      if (mailbox !== label(login)) throw mismatch();
      return { kind: 'read', uid, uidValidity };
    }
    case 'create-draft': {
      const { email, to, cc, subject, text, replyTo } = inputs[operation].parse(input);
      if (email !== login.email || (replyTo && replyTo.mailbox !== label(login))) throw mismatch();
      if (replyTo && enabledOperations.length && !enabledOperations.includes('read-message'))
        throw new ConnectorInvokeError(
          'mail_reply_scope',
          '回复草稿需要读取原邮件，请先授权阅读邮件或改为新建草稿。'
        );
      return { kind: 'draft', to, subject, text, ...(cc && { cc }), ...(replyTo && { replyTo }) };
    }
    default:
      throw new ConnectorInvokeError('mail_operation_invalid', '不支持此邮箱操作。');
  }
}

async function invokeMailbox(
  operation: string,
  input: unknown,
  exec: Pick<AccountHandle, 'secret' | 'enabledOperations' | 'markEffectStarted'> & {
    signal: AbortSignal;
  }
) {
  const readSecret = exec.secret;
  if (!readSecret) throw new ConnectorInvokeError('mail_connection_missing', '请先连接邮箱。');
  const login = loginSchema.parse(await readSecret());
  const request = parseRequest(operation, input, login, exec.enabledOperations);
  // An IMAP session must not outlive the grant or switch accounts during credential renewal.
  const revalidate = async () => {
    if (!isDeepStrictEqual(login, await readSecret()))
      throw new ConnectorInvokeError('mail_connection_changed', '邮箱连接已更新，请重新选择邮箱。');
  };
  const { runMailbox } = await import('./imap.js');
  const result = await runMailbox(login, request, exec.signal, revalidate, exec.markEffectStarted);
  if (request.kind !== 'draft') await revalidate();
  return { mailbox: label(login), ...result };
}

export function createMailPlugin(
  options: {
    localOrigin?: string;
    productApps?: {
      google?: { clientId: string } | undefined;
      outlook?: { clientId: string } | undefined;
    };
    resolveSystemProxy?: HostNetworkResolver;
  } = {}
) {
  return definePlugin({
    name: '@keeco/plugins/mail',
    inject: ['connections', 'tools'],
    apply({ connections, tools }) {
      const origin = URL.parse(options.localOrigin ?? '');
      const callback =
        origin?.protocol === 'http:' &&
        origin.hostname === '127.0.0.1' &&
        origin.href === origin.origin + '/'
          ? new URL('/api/v1/connections/oauth/callback', origin).href
          : null;
      for (const provider of ['mail', 'google-mail', 'microsoft-mail'] as const) {
        connections.provider(provider, (info, operations) => {
          if (!operations.length) throw new Error('mail_contract_missing');
          for (const { permission, id, scoped } of operations) {
            if (provider !== 'mail' && !scoped) throw new Error('mail_scopes_missing');
            tools.bind(permission, async (input, call) => {
              const account = await connections.open(call, { permission });
              const exec = { ...account, signal: call.signal };
              if (provider === 'mail') return invokeMailbox(id, input, exec);
              const { invokeCloud } = await import('./cloud.js');
              return invokeCloud(provider, id, input, exec);
            });
          }
          if (provider === 'mail')
            return {
              needsSecret: true,
              marksOwnWrites: true,
              hooks: {
                connectionLabel: (value) => label(loginSchema.parse(value)),
                sameSecretAccount(stored, submitted) {
                  const previous = loginSchema.safeParse(stored);
                  const next = loginSchema.safeParse(submitted);
                  return (
                    previous.success &&
                    next.success &&
                    previous.data.email === next.data.email &&
                    previous.data.host === next.data.host
                  );
                },
                async buildCredential(value, { signal }) {
                  const login = loginSchema.parse(value);
                  const { runMailbox } = await import('./imap.js');
                  await runMailbox(
                    login,
                    { kind: 'verify' },
                    signal,
                    async () => signal.throwIfAborted(),
                    () => {}
                  );
                  return login;
                }
              }
            };
          const clientId =
            options.productApps?.[provider === 'google-mail' ? 'google' : 'outlook']?.clientId;

          return {
            ...(clientId &&
              callback && {
                productApp: { clientId, clientType: 'public', redirectUris: [callback] }
              }),
            redirectPolicy: 'manual',
            transport: createPublicHttpsTransport({
              maxResponseBytes: 4 * 1024 * 1024,
              ...(options.resolveSystemProxy && {
                systemProxy: {
                  origins: info.endpoints.origins,
                  resolve: options.resolveSystemProxy
                }
              })
            }),
            hooks: {
              ...mailOAuthHooks(provider),
              ...(provider === 'microsoft-mail' && { canonicalOAuthScopes: canonicalGraphScopes }),
              validateOAuthRequest(redirectUri, scopes) {
                if (!callback || redirectUri !== callback)
                  throw new AuthMethodError(
                    'mail_callback_invalid',
                    '请使用当前 KeeCo 桌面端显示的回调地址。'
                  );
                if (
                  scopes.some((scope) => !Object.hasOwn(info.scopes, scope)) ||
                  info.authorizationScopes?.some((scope) => !scopes.includes(scope))
                )
                  throw new AuthMethodError(
                    'mail_scope_invalid',
                    '邮箱授权范围有误，请重新添加邮箱。'
                  );
              }
            }
          };
        });
      }
    }
  });
}

export default createMailPlugin();
