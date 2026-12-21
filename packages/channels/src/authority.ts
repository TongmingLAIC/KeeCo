import { AsyncLocalStorage } from 'node:async_hooks';
import { ChannelError, stableChannelId } from './types.js';
import type {
  ChannelCredentialsReader,
  ChannelCredentialsView,
  ChannelCredentialScope
} from './credentials.js';
import type { OutboundDelivery } from './outbound.js';
import type { ChannelAdapter, ChannelDecodeOutcome } from './registry.js';

export type CaptureMessagingInstallation = (
  provider: string,
  tenantId: string
) => Promise<(() => Promise<void>) & { readonly key: string; readonly installationId: string }>;
type Authority = { scope?: ChannelCredentialScope | undefined; check(): Promise<void> };
const current = new AsyncLocalStorage<Authority>();
export const messagingCredentialScope = () => current.getStore()?.scope;
export const assertMessagingDispatch = async () => {
  await current.getStore()?.check();
};

type MessageOutcome = Extract<
  ChannelDecodeOutcome,
  { readonly message: import('./types.js').InboundMessage }
>;
function isMessageOutcome(outcome: ChannelDecodeOutcome): outcome is MessageOutcome {
  return outcome.message !== undefined;
}

/** Checks compose: a transport cannot escape its installation or Cordis lifetime. */
export function withMessagingAuthority<T>(
  authority: Authority,
  work: () => Promise<T>
): Promise<T> {
  const parent = current.getStore();
  return current.run(
    {
      scope: authority.scope ?? parent?.scope,
      check: async () => {
        await parent?.check();
        await authority.check();
      }
    },
    work
  );
}

export function messagingAccountId(view: ChannelCredentialsView): string {
  return typeof view['accountId'] === 'string' ? view['accountId'] : view.appId;
}

/** Pin the selected account and credential revision before the first token request.
 * Revalidate before every network effect, including later chunks of a reply. */
export async function withChannelDelivery<T>(
  provider: string,
  credentials: ChannelCredentialsReader,
  input: OutboundDelivery,
  work: (view: ChannelCredentialsView, delivery: OutboundDelivery) => Promise<T>,
  accountId: (view: ChannelCredentialsView) => string = messagingAccountId
): Promise<T> {
  const delivery = structuredClone(input);
  const scope = { tenantId: delivery.tenantId };
  const read = async () => {
    const view = await credentials.resolve(provider, scope);
    if (
      !view ||
      view.provider !== provider ||
      delivery.provider !== provider ||
      !delivery.tenantId ||
      view.tenantId !== delivery.tenantId ||
      !delivery.accountId ||
      accountId(view) !== delivery.accountId
    )
      throw new ChannelError(
        'channel_event_credentials',
        'Delivery does not match its application account.'
      );
    return view;
  };
  const view = structuredClone(await read());
  const revision = JSON.stringify(view);
  return withMessagingAuthority(
    {
      scope,
      check: async () => {
        if (JSON.stringify(await read()) !== revision)
          throw new ChannelError('channel_event_credentials', 'Application credentials changed.');
      }
    },
    async () => {
      await assertMessagingDispatch();
      return work(view, delivery);
    }
  );
}

/** Shared processes retain adapters; each use requires its own live installation. */
export function authorizeMessagingAdapter(
  adapter: ChannelAdapter,
  credentials: ChannelCredentialsReader,
  capture: CaptureMessagingInstallation
): ChannelAdapter {
  const enter = async <T>(
    scope: ChannelCredentialScope | undefined,
    work: (view: ChannelCredentialsView, key: string) => Promise<T>
  ) => {
    const view = await credentials.resolve(adapter.provider, scope);
    if (!view || view.provider !== adapter.provider || (scope && view.tenantId !== scope.tenantId))
      throw new ChannelError('channel_event_credentials', 'Application credentials unavailable.');
    const selectedScope = { ...scope, tenantId: view.tenantId };
    const revision = JSON.stringify(view);
    let check: Awaited<ReturnType<CaptureMessagingInstallation>>;
    try {
      check = await capture(adapter.provider, view.tenantId);
    } catch {
      throw new ChannelError('channel_event_credentials', 'Application installation unavailable.');
    }
    return withMessagingAuthority(
      {
        scope: selectedScope,
        check: async () => {
          await check();
          if (
            JSON.stringify(await credentials.resolve(adapter.provider, selectedScope)) !== revision
          )
            throw new ChannelError('channel_event_credentials', 'Application credentials changed.');
        }
      },
      async () => {
        await assertMessagingDispatch();
        const result = await work(view, check.key);
        await assertMessagingDispatch();
        return result;
      }
    );
  };
  const decoder = adapter.decoder;
  const verifier = decoder as typeof decoder &
    Partial<import('./registry.js').ChannelEventVerifier>;
  return {
    ...adapter,
    ...(decoder
      ? {
          decoder: {
            decode: (hostname, headers, body) =>
              enter(headers.credentialScope, async (view, key) => {
                const outcome = await decoder.decode(hostname, headers, body);
                if (isMessageOutcome(outcome)) {
                  return {
                    ...outcome,
                    message: { ...outcome.message, authorizationKey: key },
                    credentialTenantId: view.tenantId,
                    assertActive: current.getStore()!.check
                  };
                }
                return {
                  ...outcome,
                  ...(outcome.interaction
                    ? {
                        authorizationKey: key,
                        credentialRevisionKey: stableChannelId('revision-', JSON.stringify(view))
                      }
                    : {}),
                  credentialTenantId: view.tenantId,
                  assertActive: current.getStore()!.check
                };
              }),
            ...(verifier.verify
              ? {
                  verify: (
                    hostname: string,
                    query: Readonly<Record<string, string | string[] | undefined>>,
                    scope?: ChannelCredentialScope
                  ) => enter(scope, () => verifier.verify!(hostname, query, scope))
                }
              : {})
          }
        }
      : {}),
    ...(adapter.sender
      ? {
          sender: {
            send: (delivery) =>
              enter({ tenantId: delivery.tenantId }, (_view, key) => {
                if (delivery.authorizationKey !== key)
                  throw new ChannelError(
                    'channel_event_unauthorized',
                    'Message installation authorization changed.'
                  );
                return adapter.sender!.send(delivery);
              }),
            ...(adapter.sender.update
              ? {
                  update: (delivery: Parameters<NonNullable<typeof adapter.sender.update>>[0]) =>
                    enter({ tenantId: delivery.tenantId }, (_view, key) => {
                      if (delivery.authorizationKey !== key)
                        throw new ChannelError(
                          'channel_event_unauthorized',
                          'Message installation authorization changed.'
                        );
                      return adapter.sender!.update!(delivery);
                    })
                }
              : {})
          }
        }
      : {})
  };
}
