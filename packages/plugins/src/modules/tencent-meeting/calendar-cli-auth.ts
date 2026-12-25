import { meetingRange, withinCalendarMonth } from './meeting-range.js';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import { credentialKey } from '@keeco/credentials';
import {
  personalOperations,
  requirePersonalGrant,
  ConnectorInvokeError,
  type PersonalConnectorDefinition
} from '@keeco/connections';
import { systemCalendarEvent } from '@keeco/contracts';
import type { CalendarAuthOptions } from '../../libraries/calendar/authorization.js';
import type { CalendarCliDriver } from './calendar-cli-driver.js';
import { TENCENT_CLI_COMMAND, TENCENT_CLI_VERSION } from './tencent-cli.js';

export type CalendarCliAuthOptions = Omit<CalendarAuthOptions, 'localOrigin'> & {
  driver: CalendarCliDriver;
};

const credential = z.object({
  ownerId: z.string().uuidv7(),
  profileId: z.string().uuidv7(),
  openId: z.string(),
  label: z.string()
});
const recordSchema = z.object({
  profileId: z.string().uuidv7(),
  phase: z.enum(['pending', 'connected', 'failed', 'cancelled']),
  error: z.string().max(200).optional(),
  connectionId: z.string().uuidv7().optional()
});
export function createCalendarCliAuth(
  options: CalendarCliAuthOptions,
  provider: { connectorId: string; label: string; key: string; calendarId: string }
) {
  const { connectorId, label } = provider;
  const fail = (message: string) =>
    Object.assign(new ConnectorInvokeError(`${connectorId}_unavailable`, message), {
      statusCode: 409
    });
  let closed = false;
  const flights = new Map<
    string,
    { controller: AbortController; url?: string; work: Promise<void> }
  >();
  const connecting = new Map<string, AbortSignal>();
  const keyFor = (ownerId: string) => credentialKey(provider.key, ownerId);
  async function actorFor(ownerId: string) {
    const actor = await options.actor();
    if (closed || !actor || actor.ownerId !== ownerId) throw fail(`本机暂时无法连接${label}。`);
    return actor;
  }
  async function connections(ownerId: string, includeRevoked = false) {
    const actor = await actorFor(ownerId);
    const values = await options.connections.listServices(actor.tenantId, actor.userId);
    await actorFor(ownerId);
    return values.filter(
      (item) =>
        item.connectorId === connectorId &&
        item.ownerId === ownerId &&
        (includeRevoked || item.status !== 'revoked')
    );
  }
  async function assertConnection(ownerId: string, id: string) {
    if (
      !(await connections(ownerId)).some(
        (item) =>
          item.connectionId === id &&
          item.status === 'active' &&
          item.grantedOperations.includes('read-events')
      )
    )
      throw fail(`${label}连接已断开，请重新授权。`);
  }
  const adapter: PersonalConnectorDefinition = {
    id: connectorId,
    provider: 'tencent-meeting',
    version: '1.0.0',
    hostRequirements: { cli: { name: TENCENT_CLI_COMMAND, versionRange: TENCENT_CLI_VERSION } },
    operations: personalOperations(connectorId, [
      {
        id: 'read-events',
        version: '1.1.0',
        inputSchema: z.toJSONSchema(meetingRange),
        title: '读取会议日程',
        effect: 'none',
        timeoutMs: 180000
      }
    ]),
    invoke: requirePersonalGrant,
    personalGrant: {
      title: `${label}`,
      sessionAuthorization: 'provider-authorization',
      accountSubject: (value) => credential.parse(value).openId,
      async connect(input) {
        const value = credential.parse(input);
        await actorFor(value.ownerId);
        const signal = connecting.get(value.profileId);
        if (!signal || signal.aborted) throw fail(`需要完成本次${label}授权。`);
        const identity = await options.driver.identity(value.ownerId, value.profileId, signal);
        await actorFor(value.ownerId);
        signal.throwIfAborted();
        if (identity.openId !== value.openId) throw fail(`${label}账号不一致，请重新授权。`);
        return value;
      },
      accountLabel: (input) => credential.parse(input).label,
      async refresh() {
        return { kind: 'expired' };
      },
      async disconnected({ ownerId, connectionId }) {
        if (!ownerId) throw fail(`${label}连接不属于本机。`);
        await options.driver.remove(ownerId, connectionId);
      },
      async invoke(operation, input, request, context) {
        if (operation !== 'read-events') throw fail(`不支持该${label}操作。`);
        const value = credential.parse(input);
        const range = meetingRange.refine(withinCalendarMonth).parse(request);
        if (!context.authority || context.authority.ownerId !== value.ownerId)
          throw fail(`${label}连接不属于本机。`);
        await actorFor(value.ownerId);
        await context.authority.revalidate();
        const signal = context.signal
          ? AbortSignal.any([context.signal, context.authority.lifetime])
          : context.authority.lifetime;
        const identity = await options.driver.identity(value.ownerId, value.profileId, signal);
        if (identity.openId !== value.openId) throw fail(`${label}账号已变化，请重新授权。`);
        await actorFor(value.ownerId);
        await context.authority.revalidate();
        signal.throwIfAborted();
        const result = await options.driver.read(
          value.ownerId,
          value.profileId,
          range.from,
          range.to,
          signal
        );
        await actorFor(value.ownerId);
        await context.authority.revalidate();
        return result;
      }
    }
  };
  async function status(ownerId: string) {
    const actor = await actorFor(ownerId);
    const record = recordSchema.safeParse(
      await options.store.readRecord(actor.tenantId, keyFor(ownerId))
    );
    const flight = flights.get(ownerId);
    const list = await connections(ownerId);
    return {
      available: options.driver.available,
      phase: flight
        ? ('pending' as const)
        : list.length
          ? ('connected' as const)
          : record.success && ['pending', 'failed'].includes(record.data.phase)
            ? ('failed' as const)
            : ('idle' as const),
      ...(flight?.url ? { authorizeUrl: flight.url } : {}),
      ...(!flight && record.success && record.data.phase === 'failed' && record.data.error
        ? { error: record.data.error }
        : {}),
      connections: list.map((item) => ({
        id: item.connectionId,
        label: item.accountLabel,
        status: item.status
      }))
    };
  }
  return {
    adapter,
    calendarId: provider.calendarId,
    status,
    assertConnection,
    async begin(ownerId: string) {
      const actor = await actorFor(ownerId);
      if (!options.driver.available) throw fail('当前设备尚未支持直接授权。');
      if (flights.has(ownerId)) return status(ownerId);
      const previous = await connections(ownerId, true);
      if (previous.some((item) => item.status !== 'revoked'))
        throw fail(`请先断开原${label}连接。`);
      if (flights.has(ownerId)) return status(ownerId);
      const profileId = newEntityId();
      const controller = new AbortController();
      // Install the flight before asynchronous work; duplicate clicks share one authorization.
      const flight = { controller, work: Promise.resolve() } as {
        controller: AbortController;
        url?: string;
        work: Promise<void>;
      };
      flights.set(ownerId, flight);
      flight.work = (async () => {
        await options.store.modifyRecord(actor.tenantId, keyFor(ownerId), async (raw) => {
          const old = recordSchema.safeParse(raw);
          if (old.success) {
            const saved = old.data;
            // Revocation may have happened while the device adapter was unloaded.
            const revoked =
              saved.connectionId === saved.profileId &&
              previous.some(
                (item) =>
                  item.connectionId === saved.profileId &&
                  item.visibility === 'personal' &&
                  item.authorizationMethod === 'provider-authorization' &&
                  item.status === 'revoked'
              );
            if (saved.phase !== 'connected' || revoked) {
              await actorFor(ownerId);
              controller.signal.throwIfAborted();
              await options.driver.remove(ownerId, saved.profileId);
            }
          }
          return { profileId, phase: 'pending' };
        });
        await actorFor(ownerId);
        controller.signal.throwIfAborted();
        await options.driver.login(ownerId, profileId, controller.signal, (url) => {
          flight.url = url;
        });
        await actorFor(ownerId);
        controller.signal.throwIfAborted();
        const identity = await options.driver.identity(ownerId, profileId, controller.signal);
        await actorFor(ownerId);
        await options.store.modifyRecord(actor.tenantId, keyFor(ownerId), async (raw) => {
          const current = recordSchema.parse(raw);
          if (
            controller.signal.aborted ||
            current.profileId !== profileId ||
            current.phase !== 'pending'
          )
            throw fail('授权已取消。');
          connecting.set(profileId, controller.signal);
          try {
            await options.connections.connect({
              ...actor,
              connectorId,
              visibility: 'personal',
              reservedConnectionId: profileId,
              authorizationMethod: 'provider-authorization',
              account: { ownerId, profileId, ...identity }
            });
          } finally {
            connecting.delete(profileId);
          }
          return { profileId, phase: 'connected', connectionId: profileId };
        });
      })()
        .catch(async (cause: unknown) => {
          const publicError = z
            .object({ calendarCliPublicMessage: z.string().max(200) })
            .safeParse(cause);
          await options.store
            .modifyRecord(actor.tenantId, keyFor(ownerId), async (raw) => {
              const current = recordSchema.safeParse(raw);
              if (
                current.success &&
                current.data.profileId === profileId &&
                current.data.phase !== 'connected'
              )
                return {
                  profileId,
                  phase: controller.signal.aborted ? 'cancelled' : 'failed',
                  ...(!controller.signal.aborted && publicError.success
                    ? { error: publicError.data.calendarCliPublicMessage }
                    : {})
                };
              return undefined;
            })
            .catch(() => {});
          await options.driver.remove(ownerId, profileId).catch(() => {});
        })
        .finally(() => {
          if (flights.get(ownerId) === flight) flights.delete(ownerId);
        });
      return status(ownerId);
    },
    async cancel(ownerId: string) {
      await actorFor(ownerId);
      const flight = flights.get(ownerId);
      if (flight) {
        flight.controller.abort();
        await flight.work;
      }
      return status(ownerId);
    },
    async calendars(ownerId: string, connectionId: string) {
      await assertConnection(ownerId, connectionId);
      return { calendars: [{ id: provider.calendarId, title: `${label}` }] };
    },
    async read(
      ownerId: string,
      connectionId: string,
      calendarId: string,
      from: string,
      to: string
    ) {
      const actor = await actorFor(ownerId);
      if (calendarId !== provider.calendarId) throw fail(`${label}来源无效。`);
      const result = await options.connections.invoke(
        actor.tenantId,
        actor.userId,
        { connectorId, connectionId, operations: ['read-events'] },
        'read-events',
        { from, to }
      );
      await actorFor(ownerId);
      return z
        .object({
          events: z.array(systemCalendarEvent).max(5000),
          cancelledIds: z.array(z.string()).max(5000)
        })
        .parse(result);
    },
    async disconnect(ownerId: string, connectionId: string) {
      const actor = await actorFor(ownerId);
      if (!(await connections(ownerId, true)).some((item) => item.connectionId === connectionId))
        throw fail(`${label}连接不属于本机。`);
      await options.connections.disconnect(actor.tenantId, actor.userId, connectionId);
    },
    async dispose() {
      closed = true;
      const work = [...flights.values()];
      for (const flight of work) flight.controller.abort();
      await Promise.allSettled(work.map((flight) => flight.work));
    }
  };
}
export type CalendarCliAuth = ReturnType<typeof createCalendarCliAuth>;
