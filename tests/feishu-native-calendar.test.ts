import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { InMemoryCredentialStore } from '@keeco/credentials';
import {
  ConnectionsHost,
  createConnectionsToolsPlugin,
  ConnectionInvokeError,
  connectorToolCapabilities,
  type ConnectionInvocationService,
  type ConnectorExec
} from '@keeco/connections';
import { InMemoryRunStore } from '@keeco/agent-runtime';
import {
  connectionToolPins,
  ConnectorToolTarget,
  HarnessBootstrap,
  sessionPluginComposition
} from '@keeco/execution-plane';
import { ToolRuntime } from '@keeco/harness/runtime/tools';
import { SystemPrompt } from '@keeco/harness/runtime/context';
import type { ExecutionBinding } from '@keeco/agent-runtime';
import { createFeishuCalendarConnector } from '../packages/plugins/src/modules/feishu/connection/adapter.js';
import {
  createFeishuProviderPlugin,
  createFeishuProviderManifestPlugin
} from '../packages/plugins/src/modules/feishu/provider/provider.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const origin = 'https://open.feishu.cn';
const calendar = {
  calendar_id: 'external-calendar',
  summary: 'Work',
  type: 'primary',
  role: 'owner',
  token: 'private-token'
};
const event = {
  event_id: 'external-event',
  summary: 'Review',
  status: 'confirmed',
  start_time: { date: '2026-10-31' },
  end_time: { date: '2026-11-01' },
  access_token: 'private-token'
};
const window = {
  calendarId: 'calendar@feishu.cn',
  from: '2026-10-31T00:00:00Z',
  to: '2026-11-01T00:00:00Z'
};
async function fixture(manifestOnly = false) {
  const context = new Context();
  cleanup.push(() => context.fiber.dispose());
  const host = new ConnectionsHost(context, { store: new InMemoryCredentialStore() });
  const fiber = await context.plugin(
    manifestOnly ? createFeishuProviderManifestPlugin() : createFeishuProviderPlugin()
  );
  const connector = host.registry.connectorOf('feishu-calendar')!;
  expect(connector).not.toBeNull();
  const controller = new AbortController();
  const sent: Request[] = [];
  const state = {
    respond: async (_request: Request): Promise<Response> =>
      Response.json({ code: 0, data: { calendar_list: [calendar], has_more: false } })
  };
  const exec: ConnectorExec = {
    signal: controller.signal,
    authority: { runId: 'isolated-run', callId: 'isolated-call', operationVersion: '2.0.0' },
    secret: async () => {
      throw new Error('Calendar must not receive a secret');
    },
    markEffectStarted: () => {
      throw new Error('Calendar read must not start a write');
    },
    fetch: Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        sent.push(request);
        return state.respond(request);
      },
      { boundOrigins: [origin] }
    )
  };
  return { context, host, fiber, connector, state, sent, exec, controller };
}

describe('native Feishu calendar', () => {
  it('mounts real domain children with separate source classes and removes them with their owner', async () => {
    const f = await fixture();
    const entries = f.host.registry.connectorsAll().filter((entry) => entry.applicationOnly);
    expect(entries).toHaveLength(15);
    expect(f.host.registry.connectorOf('feishu-application-calendar-write')).toMatchObject({
      applicationOnly: true,
      operations: expect.arrayContaining([
        expect.objectContaining({
          credentialIdentities: ['user'],
          dataClasses: ['personal-write', 'external-write']
        })
      ])
    });
    expect(f.host.registry.connectorOf('feishu-documents-personal')).toMatchObject({
      applicationOnly: true,
      operations: [
        expect.objectContaining({
          dataClasses: ['personal-read'],
          credentialIdentities: ['user', 'app']
        })
      ]
    });
    expect(f.host.registry.connectorOf('feishu-approvals-enterprise')).toMatchObject({
      operations: [
        expect.objectContaining({ credentialIdentities: ['app'], dataClasses: ['enterprise-read'] })
      ]
    });
    expect(f.host.registry.connectorOf('feishu-approvals-personal')).toBeNull();
    const facts = {
      profile: 'desktop' as const,
      platform: 'darwin' as const,
      arch: 'arm64' as const,
      publicIngress: false,
      loopbackCallback: true,
      keystore: 'keychain' as const,
      clis: {}
    };
    await f.context.plugin(
      createConnectionsToolsPlugin({ registry: () => f.host.registry, host: () => facts })
    );
    const catalog = new HarnessBootstrap({
      role: 'api',
      ownerId: 'test',
      lifecycleOwner: f.context
    }).capabilityCatalog;
    const wiki = 'connector.feishu-workspace.list-wiki-spaces';
    expect(catalog.list(wiki)).toMatchObject([{ id: wiki, registered: true, sideEffect: 'none' }]);
    expect(catalog.list('connector.feishu-documents-personal.read-document')).toEqual([]);
    const tools = connectorToolCapabilities(f.host.registry, facts);
    expect(tools.some((tool) => entries.some((entry) => entry.id === tool.connectorId))).toBe(
      false
    );
    await f.fiber.dispose();
    expect(catalog.list(wiki)).toEqual([]);
    expect(f.host.registry.connectorsAll()).toHaveLength(0);
  });
  it('mounts session calendar, document and wiki tools while retaining historical calendar credentials', async () => {
    const f = await fixture(true);
    f.host.register(createFeishuCalendarConnector());
    const lane = {
      operationOf: (id: string, operation: string) =>
        f.host.registry.connectorOf(id)?.operations.find((entry) => entry.id === operation) ?? null
    } as ConnectionInvocationService;
    const target = new ConnectorToolTarget({
      store: new InMemoryRunStore(),
      connections: () => f.host.service,
      connectionInvocation: () => lane
    });
    cleanup.push(() => target.close());
    const tools = connectionToolPins(f.host.registry, {
      profile: 'desktop',
      platform: 'darwin',
      arch: 'arm64',
      publicIngress: false,
      loopbackCallback: true,
      keystore: 'keychain',
      clis: {}
    });
    expect([...new Set(tools.map((tool) => tool.connector?.connectorId))].sort()).toEqual([
      'feishu-calendar',
      'feishu-workspace'
    ]);
    expect(tools.map((tool) => tool.capability)).toContain(
      'connector.feishu-workspace.get-wiki-node'
    );
    expect(tools.map((tool) => tool.capability)).toContain(
      'connector.feishu-workspace.append-paragraphs'
    );
    for (const tool of tools) {
      const op = lane.operationOf(tool.connector!.connectorId, tool.operations[0]!)!;
      expect(target.describeCapability(tool.capability)).toMatchObject({
        version: op.version,
        inputSchema: op.inputSchema,
        sideEffect: op.effect
      });
    }
    const scope = new Context();
    cleanup.push(() => scope.fiber.dispose());
    await scope.plugin(SystemPrompt, { includeHarnessIdentity: false });
    await scope.plugin(ToolRuntime);
    for (const plugin of await sessionPluginComposition(
      { tools } as unknown as ExecutionBinding,
      [target],
      async () => {
        throw new Error('No tool dispatch in this composition test');
      },
      async () => {
        throw new Error('No module resolution in this composition test');
      }
    ))
      await scope.plugin(plugin);
    expect(scope.tools.schemas().map((tool) => tool.name)).toEqual(
      tools.map((tool) => tool.capability)
    );
    expect(f.sent).toEqual([]);
  });

  it.each([false, true])(
    'reads calendars without secrets for provider mounting mode %s',
    async (manifestOnly) => {
      const f = await fixture(manifestOnly);
      expect(await f.connector.invoke('list-calendars', {}, f.exec)).toEqual({
        calendars: [{ id: 'external-calendar', title: 'Work' }]
      });
      expect(f.sent.map((request) => request.url)).toEqual([
        `${origin}/open-apis/calendar/v4/calendars?page_size=100`
      ]);
      expect(f.sent[0]!.headers.has('authorization')).toBe(false);
      expect(f.sent[0]!.method).toBe('GET');
      await f.fiber.dispose();
      expect(f.host.registry.connectorOf('feishu-calendar')).toBeNull();
    }
  );

  it('encodes page tokens as data and filters unreadable calendar roles', async () => {
    const f = await fixture();
    const cursor = 'https://attacker.invalid/?secret=private-token';
    f.state.respond = async (request) => {
      const url = new URL(request.url);
      expect(url.origin).toBe(origin);
      return Response.json({
        code: 0,
        data: url.searchParams.has('page_token')
          ? { calendar_list: [{ ...calendar, role: 'free_busy_reader' }], has_more: false }
          : { calendar_list: [calendar], has_more: true, page_token: cursor }
      });
    };
    expect(await f.connector.invoke('list-calendars', {}, f.exec)).toEqual({
      calendars: [{ id: 'external-calendar', title: 'Work' }]
    });
    expect(f.sent).toHaveLength(2);
    expect(new URL(f.sent[1]!.url).searchParams.get('page_token')).toBe(cursor);
  });

  it('refuses repeated cursors instead of returning a partial success', async () => {
    const f = await fixture();
    f.state.respond = async () =>
      Response.json({
        code: 0,
        data: { calendar_list: [calendar], has_more: true, page_token: 'same' }
      });
    await expect(f.connector.invoke('list-calendars', {}, f.exec)).rejects.toThrow();
    expect(f.sent).toHaveLength(2);
  });

  it('normalizes event data and bounds the requested time window', async () => {
    const f = await fixture();
    f.state.respond = async () => Response.json({ code: 0, data: { items: [event] } });
    const output = await f.connector.invoke('read-events', window, f.exec);
    expect(output).toMatchObject({
      events: [
        {
          externalId: 'external-event',
          title: 'Review',
          allDay: true,
          // Date-only boundaries keep the day stable in every viewing timezone.
          calendarDates: { start: '2026-10-31', end: '2026-11-01' },
          startsAt: '2026-10-31T00:00:00.000Z',
          endsAt: '2026-11-01T00:00:00.000Z'
        }
      ]
    });
    expect(JSON.stringify(output)).not.toContain('private-token');
    const url = new URL(f.sent[0]!.url);
    expect(url.pathname).toBe(
      '/open-apis/calendar/v4/calendars/calendar%40feishu.cn/events/instance_view'
    );
    expect(url.searchParams.get('start_time')).toBe('1793404800');
  });

  it.each([
    ['read-events', { ...window, to: '2027-01-01T00:00:00Z' }],
    ['read-events', { ...window, to: window.from }],
    ['read-events', { ...window, url: 'https://attacker.invalid' }],
    ['list-calendars', { url: 'https://attacker.invalid' }],
    ['delete', {}]
  ])('refuses invalid %s before outbound work', async (operation, input) => {
    const f = await fixture();
    await expect(f.connector.invoke(operation as string, input, f.exec)).rejects.toThrow();
    expect(f.sent).toEqual([]);
  });

  it.each([302, 401, 403, 429, 500])(
    'refuses HTTP %s without exposing the response body',
    async (status) => {
      const f = await fixture();
      f.state.respond = async () =>
        new Response('private-token', {
          status,
          headers: { location: 'https://attacker.invalid' }
        });
      const pending = f.connector.invoke('list-calendars', {}, f.exec);
      await expect(pending).rejects.toThrow();
      await expect(pending).rejects.not.toThrow('private-token');
      expect(f.sent).toHaveLength(1);
    }
  );

  it.each([
    null,
    { data: { calendar_list: [calendar], has_more: false } },
    { code: 99991668, msg: 'private-token' },
    { code: 0, data: { calendar_list: [], has_more: true } }
  ])('refuses malformed or failed provider responses %#', async (body) => {
    const f = await fixture();
    f.state.respond = async () => Response.json(body);
    const pending = f.connector.invoke('list-calendars', {}, f.exec);
    await expect(pending).rejects.toThrow();
    await expect(pending).rejects.not.toThrow('private-token');
  });

  it.each(['before', 'after'] as const)('honors cancellation %s fetching', async (when) => {
    const f = await fixture();
    if (when === 'before') f.controller.abort();
    else
      f.state.respond = async () => {
        f.controller.abort();
        return Response.json({ code: 0, data: { calendar_list: [calendar], has_more: false } });
      };
    await expect(f.connector.invoke('list-calendars', {}, f.exec)).rejects.toThrow();
    expect(f.sent).toHaveLength(when === 'before' ? 0 : 1);
  });

  it('preserves a live authorization refusal from the gateway', async () => {
    const f = await fixture();
    const error = new ConnectionInvokeError('connection_reauth', 'Revoked');
    f.state.respond = async () => {
      throw error;
    };
    await expect(f.connector.invoke('list-calendars', {}, f.exec)).rejects.toBe(error);
  });

  it('retains public-address and request-size bounds in the provider transport', async () => {
    const f = await fixture();
    const transport = f.host.registry.providerOf('feishu')!.transport;
    await expect(
      Promise.resolve(transport?.prepare(new Request('https://127.0.0.1/private')))
    ).rejects.toMatchObject({ code: 'http_request_invalid_url' });
  });
});
