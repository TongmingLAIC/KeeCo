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
  NativeAgentTools,
  sessionPluginComposition
} from '@keeco/execution-plane';
import { searchToolCatalog } from '@keeco/plugins/sessions';
import { ToolRuntime } from '@keeco/harness/runtime/tools';
import { SystemPrompt } from '@keeco/harness/runtime/context';
import type { ExecutionBinding } from '@keeco/agent-runtime';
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
  async function sessionTools() {
    const f = await fixture();
    expect(f.host.service.personalConnectorOf('feishu-calendar')).toBe(f.connector);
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
    return { tools, scope, lane, target, sent: f.sent };
  }

  it('mounts session calendar, document and wiki tools while retaining historical calendar credentials', async () => {
    const { tools, scope, lane, target, sent } = await sessionTools();
    expect([...new Set(tools.map((tool) => tool.connector?.connectorId))].sort()).toEqual([
      'feishu-base',
      'feishu-bot',
      'feishu-calendar',
      'feishu-drive',
      'feishu-mcp',
      'feishu-minutes',
      'feishu-sheets',
      'feishu-task',
      'feishu-whiteboard',
      'feishu-workspace'
    ]);
    expect(tools.map((tool) => tool.capability)).toContain(
      'connector.feishu-workspace.get-wiki-node'
    );
    expect(tools.map((tool) => tool.capability)).toContain(
      'connector.feishu-workspace.append-paragraphs'
    );
    expect(
      target.describeCapability('connector.feishu-workspace.replace-text-block')?.businessOperation
    ).toEqual({ scope: 'feishu.document-block', objectFields: ['blockId'], checkTool: '' });
    expect(
      target.describeCapability('connector.feishu-bot.send-attachment')?.businessOperation
    ).toEqual({
      scope: 'feishu.bot-attachment',
      objectFields: ['receiveId', 'attachmentId'],
      checkTool: ''
    });
    expect(tools.map((tool) => tool.capability)).toContain('connector.feishu-drive.list-files');
    expect(tools.map((tool) => tool.capability)).toContain(
      'connector.feishu-drive.search-documents'
    );
    expect(tools.map((tool) => tool.capability)).toContain(
      'connector.feishu-sheets.read-sheet-range'
    );
    expect(tools.map((tool) => tool.capability)).toContain('connector.feishu-sheets.cells-get');
    expect(tools.map((tool) => tool.capability)).toContain('connector.feishu-sheets.list-sheets');
    expect(tools.map((tool) => tool.capability)).toContain(
      'connector.feishu-base.read-base-records'
    );
    expect(tools.map((tool) => tool.capability)).toContain('connector.feishu-base.table-list');
    expect(tools.map((tool) => tool.capability)).toContain('connector.feishu-base.field-list');
    expect(tools.map((tool) => tool.capability)).toContain('connector.feishu-task.read-task');
    expect(tools.map((tool) => tool.capability)).toContain('connector.feishu-task.get-my-tasks');
    expect(tools.map((tool) => tool.capability)).toContain('connector.feishu-task.search');
    expect(tools.map((tool) => tool.capability)).toContain('connector.feishu-task.list-tasklists');
    expect(tools.map((tool) => tool.capability)).toContain(
      'connector.feishu-minutes.read-transcript'
    );
    expect(tools.map((tool) => tool.capability)).toContain('connector.feishu-mcp.add-comments');
    expect(tools.map((tool) => tool.capability)).toContain('connector.feishu-minutes.search');
    expect(tools.map((tool) => tool.capability)).toContain('connector.feishu-minutes.detail');
    expect(tools.map((tool) => tool.capability)).toContain('connector.feishu-minutes.artifacts');
    expect(tools.map((tool) => tool.capability)).toContain(
      'connector.feishu-whiteboard.read-nodes'
    );
    expect(tools.map((tool) => tool.capability)).toContain(
      'connector.feishu-whiteboard.export-source'
    );
    for (const tool of tools) {
      const op = lane.operationOf(tool.connector!.connectorId, tool.operations[0]!)!;
      expect(target.describeCapability(tool.capability)).toMatchObject({
        version: op.version,
        inputSchema: op.inputSchema,
        sideEffect: op.effect
      });
    }
    expect(scope.tools.schemas().map((tool) => tool.name)).toEqual(
      tools.map((tool) => tool.capability)
    );
    expect(sent).toEqual([]);
  });

  it('discovers personal tasks and meeting notes alongside other session tools', async () => {
    const native = new NativeAgentTools({ store: new InMemoryRunStore() });
    const { scope, sent } = await sessionTools();
    const catalog = [
      ...native.capabilities.map((id) => native.describeCapability(id)!),
      ...scope.tools.schemas().map(({ name, description, parameters }) => ({
        id: name,
        description,
        inputSchema: parameters
      }))
    ];
    const discover = (query: string) => searchToolCatalog(catalog, { query }).loadedTools;
    expect(discover('飞书考勤打卡')).toContain('connector.feishu-mcp.discover');
    expect(discover('飞书审批和 OKR')).toContain('connector.feishu-mcp.discover');
    expect(discover('飞书创建任务')).toContain('connector.feishu-mcp.task-v2-task-create');
    expect(discover('飞书发送文本消息')).toContain('connector.feishu-mcp.im-v1-message-create');
    expect(discover('用飞书机器人把这张附件图片发到发布群')).toContain(
      'connector.feishu-bot.send-attachment'
    );
    expect(discover('帮我把这张照片发到飞书项目群')).toContain(
      'connector.feishu-bot.send-attachment'
    );
    expect(discover('飞书查询日历忙闲')).toContain(
      'connector.feishu-mcp.calendar-v4-freebusy-list'
    );
    expect(discover('查看飞书本周日程')[0]).toBe('connector.feishu-calendar.read-events');
    expect(discover('本周到期待办')[0]).toBe('connector.feishu-task.get-my-tasks');
    expect(discover('飞书妙记的总结和待办')[0]).toBe('connector.feishu-minutes.artifacts');
    expect(discover('飞书 获取会议纪要')).toEqual(
      expect.arrayContaining([
        'connector.feishu-minutes.search',
        'connector.feishu-minutes.artifacts'
      ])
    );
    expect(discover('飞书清单里的任务和子任务')).toEqual(
      expect.arrayContaining([
        'connector.feishu-task.list-tasklists',
        'connector.feishu-task.list-tasklist-tasks',
        'connector.feishu-task.list-subtasks'
      ])
    );
    expect(discover('查看子任务')[0]).toBe('connector.feishu-task.list-subtasks');
    expect(sent).toEqual([]);
  });

  it.each([false, true])(
    'reads calendars without secrets for provider mounting mode %s',
    async (manifestOnly) => {
      const f = await fixture(manifestOnly);
      expect(await f.connector.invoke('list-calendars', {}, f.exec)).toEqual({
        calendars: [{ id: 'external-calendar', title: 'Work' }],
        coverage: { total: 1, returned: 1 }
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
      calendars: [{ id: 'external-calendar', title: 'Work' }],
      coverage: { total: 1, returned: 1 }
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
    await expect(f.connector.invoke('list-calendars', {}, f.exec)).rejects.toMatchObject({
      code: 'feishu_page_limit'
    });
    expect(f.sent).toHaveLength(2);
  });

  it('reports calendar list page overflow instead of a partial success', async () => {
    const f = await fixture();
    let page = 0;
    f.state.respond = async () =>
      Response.json({
        code: 0,
        data: {
          calendar_list: [{ ...calendar }],
          has_more: true,
          page_token: String(++page)
        }
      });
    await expect(f.connector.invoke('list-calendars', {}, f.exec)).rejects.toMatchObject({
      code: 'feishu_page_limit'
    });
    expect(f.sent).toHaveLength(100);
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

  it('accepts a timezone offset and converts it to the same epoch', async () => {
    const f = await fixture();
    f.state.respond = async () => Response.json({ code: 0, data: { items: [] } });
    await f.connector.invoke(
      'read-events',
      {
        ...window,
        from: '2026-10-31T08:00:00+08:00',
        to: '2026-11-01T08:00:00+08:00'
      },
      f.exec
    );
    const url = new URL(f.sent[0]!.url);
    expect(url.searchParams.get('start_time')).toBe('1793404800');
    expect(url.searchParams.get('end_time')).toBe('1793491200');
  });

  it.each([{}, { items: null }])('accepts an empty Feishu instance response %j', async (data) => {
    const f = await fixture();
    f.state.respond = async () => Response.json({ code: 0, data });
    expect(await f.connector.invoke('read-events', window, f.exec)).toEqual({
      events: [],
      coverage: { total: 0, returned: 0 }
    });
    expect(f.sent).toHaveLength(1);
  });

  it('keeps times and the location of a timed event', async () => {
    const f = await fixture();
    f.state.respond = async () =>
      Response.json({
        code: 0,
        data: {
          items: [
            {
              ...event,
              start_time: { timestamp: '1793412000' },
              end_time: { timestamp: '1793415600' },
              location: { name: '会议室 A' }
            }
          ]
        }
      });
    expect(await f.connector.invoke('read-events', window, f.exec)).toMatchObject({
      events: [
        {
          startsAt: '2026-10-31T02:00:00.000Z',
          endsAt: '2026-10-31T03:00:00.000Z',
          allDay: false,
          text: '会议室 A'
        }
      ]
    });
  });

  it('reports a malformed provider response separately from invalid input', async () => {
    const f = await fixture();
    f.state.respond = async () =>
      Response.json({ code: 0, data: { items: [{ event_id: 'bad' }] } });
    await expect(f.connector.invoke('read-events', window, f.exec)).rejects.toMatchObject({
      code: 'feishu_response_invalid'
    });
    expect(f.sent).toHaveLength(1);
  });

  it('reports an invalid time as an input error instead of an authorization failure', async () => {
    const f = await fixture();
    await expect(
      f.connector.invoke('read-events', { ...window, from: '2026-10-31' }, f.exec)
    ).rejects.toMatchObject({
      code: 'feishu_invalid_input',
      message: expect.stringContaining('时间')
    });
    expect(f.sent).toEqual([]);
  });

  it('maps a missing-scope business code', async () => {
    const f = await fixture();
    f.state.respond = async () =>
      Response.json({ code: 99991679, msg: 'user did not grant the scope' }, { status: 403 });
    await expect(f.connector.invoke('read-events', window, f.exec)).rejects.toMatchObject({
      code: 'feishu_scope_missing'
    });
  });

  it('maps a not-found business code', async () => {
    const f = await fixture();
    f.state.respond = async () => Response.json({ code: 981003, msg: 'not found' });
    await expect(f.connector.invoke('read-events', window, f.exec)).rejects.toMatchObject({
      code: 'feishu_calendar_not_found'
    });
  });

  it('maps the instance-cap business code to an actionable error', async () => {
    const f = await fixture();
    f.state.respond = async () => Response.json({ code: 193104, msg: 'too many instances' });
    await expect(
      f.connector.invoke(
        'read-events',
        { ...window, from: '2026-10-31T00:00:00Z', to: '2026-10-31T02:00:00Z' },
        f.exec
      )
    ).rejects.toMatchObject({
      code: 'feishu_calendar_too_many_instances',
      message: expect.stringContaining('缩小时间范围')
    });
    expect(f.sent).toHaveLength(1);
  });

  it('bisects a window over the instance cap and merges deduplicated halves', async () => {
    const f = await fixture();
    const from = 1793404800;
    const mid = 1793448000;
    const to = 1793491200;
    const requested: [string, string][] = [];
    // The event crossing the midpoint is returned by both halves.
    const crossing = {
      event_id: 'crossing',
      summary: 'Crossing',
      status: 'confirmed',
      start_time: { timestamp: String(mid - 3600) },
      end_time: { timestamp: String(mid + 3600) }
    };
    const local = (start: number) => ({
      event_id: `local-${start}`,
      summary: 'Local',
      status: 'confirmed',
      start_time: { timestamp: String(start) },
      end_time: { timestamp: String(start + 1800) }
    });
    f.state.respond = async (request) => {
      const url = new URL(request.url);
      const start = url.searchParams.get('start_time')!;
      const end = url.searchParams.get('end_time')!;
      requested.push([start, end]);
      if (requested.length === 1) return Response.json({ code: 193104, msg: 'too many instances' });
      return Response.json({
        code: 0,
        data: { items: [crossing, local(Number(start) === from ? from + 60 : mid + 60)] }
      });
    };
    const output = (await f.connector.invoke('read-events', window, f.exec)) as {
      events: { externalId: string }[];
    };
    expect(requested).toEqual([
      [String(from), String(to)],
      [String(from), String(mid)],
      [String(mid), String(to)]
    ]);
    expect(output.events.map((item) => item.externalId)).toEqual([
      `local-${from + 60}`,
      'crossing',
      `local-${mid + 60}`
    ]);
  });

  it('reports an actionable error when a two-hour window still exceeds the cap', async () => {
    const f = await fixture();
    f.state.respond = async () => Response.json({ code: 193104, msg: 'too many instances' });
    await expect(
      f.connector.invoke(
        'read-events',
        { ...window, from: '2026-10-31T00:00:00Z', to: '2026-10-31T04:00:00Z' },
        f.exec
      )
    ).rejects.toMatchObject({
      code: 'feishu_calendar_too_many_instances',
      message: expect.stringContaining('缩小时间范围')
    });
    // The window splits once; the left half fails first and the right half is
    // never requested (fail fast, matching lark-cli).
    expect(f.sent).toHaveLength(2);
  });

  it('accepts a full window of 1000 instances', async () => {
    const f = await fixture();
    f.state.respond = async () =>
      Response.json({
        code: 0,
        data: {
          items: Array.from({ length: 1000 }, (_, index) => ({
            event_id: `event-${index}`,
            summary: 'Busy',
            status: 'confirmed',
            start_time: { timestamp: String(1793404800 + index * 60) },
            end_time: { timestamp: String(1793404800 + index * 60 + 30) }
          }))
        }
      });
    const output = (await f.connector.invoke('read-events', window, f.exec)) as {
      events: unknown[];
    };
    expect(output.events).toHaveLength(1000);
    expect(f.sent).toHaveLength(1);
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
