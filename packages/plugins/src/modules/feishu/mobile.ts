import { mobileHostPlugin } from '@keeco/plugin-metadata/host';
import {
  credentialKey,
  SqlCredentialStore,
  type CredentialSecretsSource
} from '@keeco/credentials';
import { ConnectorInvokeError } from '@keeco/connections/portable';
import { newEntityId } from '@keeco/ids';
import {
  mobileFeishuAccess,
  mobileFeishuGroups,
  mobileFeishuRequest,
  mobileFeishuResponse,
  type MobileFeishuRequest,
  type MobileFeishuResponse
} from '@keeco/contracts/mobile-native-bridge';
import { z } from 'zod';
import {
  createFeishuApi,
  feishuAppInput,
  feishuCredential,
  FeishuScopeDenied,
  FEISHU_CALENDAR_SCOPES
} from './connection/api.js';
import {
  createFeishuWebAuthorization,
  FeishuConsentRejected,
  webChallenge
} from './connection/web-auth.js';
import { invokeFeishuCalendar } from './provider/calendar-protocol.js';

import { mobileOfficeReads } from './mobile-office.js';
import { mobileInboxReads } from './mobile-inbox.js';

export const mobileFeishuReads = [...mobileOfficeReads, ...mobileInboxReads];

export const feishuCalendars = 'feishu-calendar.list-calendars';
export const feishuEvents = 'feishu-calendar.read-events';
export const feishuTasks = 'feishu-task.get-my-tasks';
export const feishuReads = [
  feishuCalendars,
  feishuEvents,
  feishuTasks,
  ...mobileFeishuReads.map((t) => t.id)
];

export const createMobilePlugin = mobileHostPlugin('keeco-feishu');

const record = z.object({
  id: z.uuidv7(),
  access: mobileFeishuAccess,
  groups: mobileFeishuGroups.optional()
});
const stateSchema = z.discriminatedUnion('phase', [
  record.extend({
    phase: z.literal('waiting'),
    challenge: webChallenge,
    app: feishuAppInput.optional()
  }),
  record.extend({ phase: z.literal('registered'), app: feishuAppInput }),
  record.extend({ phase: z.literal('connected'), credential: feishuCredential }),
  record.extend({ phase: z.literal('expired') })
]);
type State = z.infer<typeof stateSchema>;
type Access = State['access'];
const taskPage = z.object({
  items: z
    .array(z.object({ guid: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), summary: z.string() }))
    .max(30)
    .nullish(),
  has_more: z.boolean(),
  page_token: z.string().optional()
});
const events = z.array(
  z.object({
    externalId: z.string(),
    title: z.string(),
    startsAt: z.string(),
    endsAt: z.string(),
    allDay: z.boolean(),
    status: z.string()
  })
);
const calendars = z.array(z.object({ id: z.string(), title: z.string() }));
function scopesFor(mode: Access, groups: readonly string[] = []) {
  return [
    ...new Set([
      ...(mode === 'calendar' || mode === 'both' ? FEISHU_CALENDAR_SCOPES : ['offline_access']),
      ...(mode === 'tasks' || mode === 'both' ? ['task:task:read'] : []),
      ...mobileFeishuReads
        .filter((read) => groups.includes(read.group))
        .flatMap((read) => read.scopes)
    ])
  ];
}

// Additional queries stay inside the trusted session. The public bridge never accepts a tool or URL.
export type MobileFeishuQuery = {
  action: 'query';
  id: string;
  tool: string;
  args: Record<string, unknown>;
};
type Reply = MobileFeishuResponse | { phase: 'query'; id: string; value: Record<string, unknown> };
const searches = new Set([
  'attendance/v1/user_tasks/query',
  'mail/v1/user_mailboxes/me/search',
  'suite/docs-api/search/object',
  'search/v2/message',
  'vc/v1/meetings/search',
  'minutes/v1/minutes/search'
]);
function isSearch(path: string) {
  const resource = path.split('?')[0]!;
  return (
    searches.has(resource) ||
    /^bitable\/v1\/apps\/[A-Za-z0-9_-]+\/tables\/[A-Za-z0-9_-]+\/records\/search$/u.test(resource)
  );
}

export interface MobileFeishuHost {
  engine: ConstructorParameters<typeof SqlCredentialStore>[0];
  box: CredentialSecretsSource;
  tenantId: string;
  ownerId: string;
  deviceId: string;
  installationId: string;
  now(): number;
  check(): Promise<void>;
  fetch: typeof fetch;
}

function publicState(state: State | undefined, now: number): MobileFeishuResponse {
  if (!state) return { phase: 'idle' };
  const { id, access } = state;
  const selected = state.groups ? { groups: state.groups } : {};
  if (state.phase === 'registered') return { phase: 'registered', id };
  if (state.phase === 'connected') {
    if (
      scopesFor(access, state.groups).some((scope) => !state.credential.scopes.includes(scope)) ||
      (state.credential.expiresAt <= now + 30_000 && state.credential.refreshExpiresAt <= now)
    )
      return { phase: 'expired', id };
    return { phase: 'connected', id, access, ...selected, label: state.credential.label };
  }
  if (state.phase === 'waiting' && state.challenge.expiresAt > now) {
    const { stage, userCode, expiresAt, nextPollAt, authorizeUrl } = state.challenge;
    // Only the public user code crosses the bridge. Reconstruct the two known URLs in the client.
    const uri = new URL(authorizeUrl);
    const expected =
      stage === 'application'
        ? 'https://open.feishu.cn/page/cli'
        : 'https://accounts.feishu.cn/oauth/v1/device/verify';
    if (
      uri.origin + uri.pathname !== expected ||
      [...uri.searchParams].some(([key, value]) => key !== 'user_code' || value !== userCode)
    )
      throw Error('invalid_verification');
    return mobileFeishuResponse.parse({
      phase: 'waiting',
      id,
      access,
      ...selected,
      stage,
      userCode,
      expiresAt,
      retryInMs: Math.max(0, Math.min(expiresAt, nextPollAt) - now)
    });
  }
  return { phase: 'expired', id };
}

/** The host serializes commands per installation and checks that the exact component still owns each commit. */
export async function mobileFeishu(
  host: MobileFeishuHost,
  raw: unknown
): Promise<MobileFeishuResponse> {
  const response = await dispatch(host, mobileFeishuRequest.parse(raw));
  return mobileFeishuResponse.parse(response);
}

export async function mobileFeishuQuery(host: MobileFeishuHost, request: MobileFeishuQuery) {
  const result = await dispatch(host, request);
  if (result.phase !== 'query' || result.id !== request.id) {
    if (result.phase === 'error' && result.reason === 'failed')
      throw Error('飞书查询失败，请检查读取权限和查询条件。');
    throw Error('飞书授权已变更或失效，请检查本机连接后重新查询。');
  }
  return result.value;
}

async function dispatch(
  host: MobileFeishuHost,
  request: MobileFeishuRequest | MobileFeishuQuery
): Promise<Reply> {
  const address = credentialKey(
    'feishu-mobile',
    'owner-' + host.ownerId + '-' + host.deviceId + '-' + host.installationId
  );
  const store = new SqlCredentialStore(host.engine, host.box);
  const tenant = host.tenantId;
  await host.check();
  const stored = await store.readRecord(tenant, address);
  let current = stored === undefined ? undefined : stateSchema.parse(stored);
  async function save(next: State) {
    await host.check();
    const parsed = stateSchema.parse(next);
    await store.modifyRecord(tenant, address, () => parsed);
    current = parsed;
  }
  async function execute(command: MobileFeishuRequest | MobileFeishuQuery): Promise<Reply> {
    const now = host.now();
    const state = current;
    if ('id' in command && command.id !== state?.id) return { phase: 'error', reason: 'changed' };
    if (command.action === 'disconnect') {
      await host.check();
      await store.deleteRecord(tenant, address);
      return { phase: 'idle' };
    }
    if (command.action === 'status') return publicState(state, now);
    const access = state?.access ?? (command.action === 'connect' ? command.access : undefined);
    if (!access) return { phase: 'error', reason: 'changed' };
    const groups: readonly string[] =
      (state ? state.groups : command.action === 'connect' ? command.groups : undefined) ?? [];
    const scopes = scopesFor(access, groups);
    const selected = groups.length ? { groups: mobileFeishuGroups.parse(groups) } : {};
    const api = createFeishuApi(
      async (url, init) => {
        await host.check();
        if (
          typeof url !== 'string' ||
          !/^https:\/\/(accounts\.feishu\.cn\/oauth\/|open\.feishu\.cn\/open-apis\/)/.test(url)
        )
          throw Error('unexpected_host');
        return host.fetch(url, init);
      },
      host.now,
      scopes
    );
    const auth = createFeishuWebAuthorization(api, scopes);
    const begin = async (app?: z.infer<typeof feishuAppInput>) => {
      const challenge = await auth.begin(app);
      const waiting: State = {
        phase: 'waiting',
        id: newEntityId(),
        access,
        ...selected,
        challenge,
        ...(app ? { app } : {})
      };
      const view = publicState(waiting, host.now());
      await save(waiting);
      return view;
    };
    if (!state) return command.action === 'connect' ? begin() : { phase: 'idle' };
    const { id } = state;
    const expire = async (): Promise<MobileFeishuResponse> => {
      await save({ phase: 'expired', id, access, ...selected });
      return { phase: 'expired', id };
    };
    const consent = async (app: z.infer<typeof feishuAppInput>): Promise<MobileFeishuResponse> => {
      try {
        return await begin(app);
      } catch {
        // Application registration succeeded. A failed second handoff must remain cancellable.
        return { phase: 'registered', id };
      }
    };
    if (state.phase === 'registered')
      return command.action === 'poll' ? consent(state.app) : publicState(state, now);
    if (command.action === 'connect') return publicState(state, now);
    if (state.phase === 'waiting') {
      const { challenge } = state;
      if (challenge.expiresAt <= now) return expire();
      if (command.action !== 'poll' || challenge.nextPollAt > now) return publicState(state, now);
      try {
        const result = await auth.poll(challenge, state.app);
        if (challenge.expiresAt <= host.now()) return expire();
        if (result.kind === 'pending') {
          const interval = challenge.interval + (result.slowDown ? 5000 : 0);
          await save({
            ...state,
            challenge: { ...challenge, interval, nextPollAt: host.now() + interval }
          });
        } else if (result.kind === 'configured') {
          const app = feishuAppInput.parse(result.app);
          await save({ phase: 'registered', id, access, ...selected, app });
          return consent(app);
        } else {
          const credential = feishuCredential.parse(result.credential);
          if (
            !credential.subject.trim() ||
            !credential.tenant.trim() ||
            credential.scopes.some((scope) => !scopes.includes(scope))
          )
            return expire();
          await save({ phase: 'connected', id, access, ...selected, credential });
        }
      } catch (error) {
        if (error instanceof FeishuConsentRejected || error instanceof FeishuScopeDenied) {
          await store.deleteRecord(tenant, address);
          return { phase: 'error', reason: 'denied' };
        }
        if (current?.phase === 'waiting')
          await save({
            ...state,
            challenge: { ...challenge, nextPollAt: host.now() + challenge.interval }
          });
        return { phase: 'error', reason: 'retry' };
      }
      return publicState(current, host.now());
    }
    if (state.phase !== 'connected' || command.action === 'poll') return publicState(state, now);
    const tool =
      command.action === 'query' ? mobileFeishuReads.find((t) => t.id === command.tool) : undefined;
    if (command.action === 'query') {
      if (!tool || !groups.includes(tool.group) || !tool.schema.safeParse(command.args).success)
        return { phase: 'error', reason: 'denied' };
    } else if (
      access !== 'both' &&
      access !== (command.action === 'tasks' ? 'tasks' : 'calendar')
    ) {
      return { phase: 'error', reason: 'denied' };
    }
    // An update can add scopes to a group. Do not let refresh silently broaden an earlier grant.
    if (scopes.some((scope) => !state.credential.scopes.includes(scope))) return expire();
    let credential = state.credential;
    if (credential.expiresAt <= now + 30_000) {
      // A refresh token is single-use. A crash during an exchange must never replay it.
      await expire();
      if (credential.refreshExpiresAt <= now) return { phase: 'expired', id };
      try {
        const next = await api.token(credential, {
          grant_type: 'refresh_token',
          refresh_token: credential.refreshToken,
          scope: scopes.join(' ')
        });
        if (
          next.subject !== credential.subject ||
          next.tenant !== credential.tenant ||
          next.scopes.some((scope) => !scopes.includes(scope))
        )
          return { phase: 'expired', id };
        credential = next;
        await save({ ...state, credential });
      } catch {
        return { phase: 'expired', id };
      }
    }
    const read = async (path: string) => api.request(path, credential.accessToken);
    try {
      if (command.action === 'query' && tool) {
        try {
          const value = await tool.read(
            command.args,
            async (path, body) => {
              if (body !== undefined && !isSearch(path)) throw Error('unexpected_method');
              return api.request(path, credential.accessToken, body);
            },
            credential.subject
          );
          if (JSON.stringify(value).length > 65536) throw Error('result_too_large');
          return { phase: 'query', id, value };
        } catch (error) {
          if (error instanceof ConnectorInvokeError && error.code === 'feishu_token_expired')
            return expire();
          return { phase: 'error', reason: 'failed' };
        }
      }
      if (command.action === 'tasks') {
        const query = new URLSearchParams({
          type: 'my_tasks',
          completed: 'false',
          page_size: '30'
        });
        if (command.cursor) query.set('page_token', command.cursor);
        const page = taskPage.parse((await read('task/v2/tasks?' + query.toString()))['data']);
        if (page.has_more && (!page.page_token || page.page_token === command.cursor))
          throw Error('invalid_page');
        return {
          phase: 'tasks',
          id,
          items: (page.items ?? []).map(({ guid, summary }) => ({
            guid,
            title: summary.slice(0, 500)
          })),
          ...(page.has_more ? { cursor: page.page_token! } : {})
        };
      }
      const protocol = { request: read, now: host.now, revalidate: host.check };
      if (command.action === 'calendars') {
        const result = await invokeFeishuCalendar('list-calendars', {}, protocol);
        const list = calendars.parse(result['calendars']);
        const offset = command.offset ?? 0;
        const nextOffset = offset + 24;
        return {
          phase: 'calendars',
          id,
          items: list
            .slice(offset, nextOffset)
            .map(({ id, title }) => ({ calendarId: id, title: title.slice(0, 500) })),
          ...(nextOffset < list.length ? { nextOffset } : {})
        };
      }
      if (command.action !== 'events') return { phase: 'error', reason: 'changed' };
      const { calendarId, from, to } = command;
      const result = await invokeFeishuCalendar('read-events', { calendarId, from, to }, protocol);
      const start = Date.parse(from);
      const end = Date.parse(to);
      const active = events.parse(result['events']).filter((item) => {
        if (item.status === 'cancelled') return false;
        // Date-only events carry floating midnight dates. Compare them on the device calendar.
        const time = (iso: string) =>
          Date.parse(item.allDay ? iso.slice(0, 10) + 'T00:00:00' : iso);
        return time(item.startsAt) < end && time(item.endsAt) > start;
      });
      return {
        phase: 'events',
        id,
        items: active.slice(0, 100).map(({ externalId, title, startsAt, endsAt, allDay }) => ({
          eventId: externalId,
          title,
          startsAt,
          endsAt,
          allDay
        })),
        more: active.length > 100
      };
    } catch (error) {
      if (error instanceof ConnectorInvokeError && error.code === 'feishu_token_expired')
        return expire();
      throw error;
    }
  }
  const response = await execute(request);
  await host.check();
  return response;
}
