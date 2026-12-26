import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserActivityProvider } from './BrowserActivityIndicator';
import { InteractionView } from './InteractionView';

/**
 * WP06 交互控制面组合：state → 观看协商 → 三 lane 的真实接线（fetch 与
 * WebSocket 均为测试替身，替的是传输而不是组件逻辑）。诚实路径也在测：
 * transport 'none' 时不建连接；Esc 是键盘停止入口。
 */

const fetchMock = vi.fn();

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  readonly protocol: string;
  readonly sent: string[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  onclose?: (event: { code: number; reason: string }) => void;

  constructor(_url: string | URL, protocols?: string | string[]) {
    this.protocol = Array.isArray(protocols) ? (protocols[0] ?? '') : (protocols ?? '');
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  serverOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  receive(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) });
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1000, reason: '' });
  }
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

interface TestRoutes {
  transport: string;
  mode: 'agent' | 'human';
  waitingOn: 'human_input' | 'agent_step' | 'nothing';
  continuation?: { sessionId: string; installationId: string; controlVersion: number };
  handbackObservationFails?: boolean;
  desktop?: boolean;
  desktopMode?: 'background' | 'ready' | 'realtime' | 'blocked' | 'interrupted';
  agentHasControl?: boolean;
  foregroundRef?: string;
  foregroundEffect?: string;
  fence?: number;
}

function installFetchRoutes(routes: TestRoutes): string[] {
  const calls: string[] = [];
  fetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    if (url.pathname.endsWith('/navigation'))
      return jsonResponse(
        init?.method === 'POST'
          ? { navigated: true }
          : { url: 'https://example.test/', title: 'Example', canGoBack: true, canGoForward: false }
      );
    if (url.pathname.endsWith('/state'))
      return jsonResponse({
        resourceId: 'r1',
        controlMode: routes.mode,
        ...(routes.desktop
          ? {
              desktop: true,
              desktopMode: routes.desktopMode,
              agentHasControl: routes.agentHasControl
            }
          : {}),
        controller: null,
        waitingOn: routes.waitingOn,
        fence: routes.fence ?? (calls.includes('POST /api/v1/interactions/r1/resume') ? 5 : 3),
        revision: 4,
        eventCursor: 'e1',
        lastFrameAt: null
      });
    if (url.pathname.endsWith('/observe'))
      return jsonResponse({
        observationId: routes.foregroundRef
          ? 'obs-' + calls.filter((c) => c.endsWith('/observe')).length
          : 'obs-1',
        targetRef: routes.desktop ? 'desktop' : 'frame:main',
        resourceId: 'r1',
        activationId: 'a1',
        generation: 1,
        capturedAt: '2026-10-14T00:00:00Z',
        revision: 6,
        parts: routes.desktop
          ? [
              {
                mode: 'ax',
                nodes: [
                  {
                    ref: 'view-display-1',
                    axRole: 'AXDisplay',
                    label: 'Display',
                    supportedActions: ['AXPress']
                  },
                  {
                    ref: 'view-window-42-99',
                    axRole: 'AXWindow',
                    label: 'Open fixture',
                    supportedActions: ['AXPress']
                  },
                  ...(routes.foregroundRef
                    ? [
                        {
                          ref: routes.foregroundRef,
                          axRole: 'AXButton',
                          label: 'Desktop handoff',
                          supportedActions: ['AXPress']
                        }
                      ]
                    : [])
                ]
              }
            ]
          : [
              {
                mode: 'dom',
                nodes: [
                  { ref: 'dom:btn', role: 'button', name: '提交' },
                  { ref: 'dom:name', role: 'textbox', name: '姓名' }
                ]
              }
            ]
      });
    if (url.pathname.endsWith('/view'))
      return jsonResponse({
        transport: routes.transport,
        ticketRef: 'ticket-1',
        expiresAt: '2026-10-14T01:00:00Z',
        presentationFeatures: []
      });
    if (url.pathname.endsWith('/takeover'))
      return jsonResponse({
        controlMode: 'human',
        nodeConfirmed: true,
        inFlightUnknown: []
      });
    if (url.pathname.endsWith('/controller-token'))
      return jsonResponse({ controllerToken: 'tok-1' });
    if (url.pathname.endsWith('/resume')) {
      if (routes.handbackObservationFails) {
        routes.handbackObservationFails = false;
        routes.mode = 'agent';
        routes.waitingOn = 'nothing';
        routes.fence = 4;
        return jsonResponse(
          {
            error: {
              code: 'handback_observation_failed',
              message: '网页暂时无法读取，请重试交还。'
            }
          },
          503
        );
      }
      return jsonResponse({
        ...(url.searchParams.get('workflow') === 'true' && routes.continuation
          ? { continuation: routes.continuation }
          : {}),
        controlMode: 'agent',
        fence: routes.fence ?? 5,
        observationId: 'obs-2',
        regrantedLeaseId: null
      });
    }
    if (url.pathname.endsWith('/stop'))
      return jsonResponse({ stopped: true, stopConfirmed: true, leftovers: [] });
    if (url.pathname.endsWith('/action'))
      return jsonResponse({ receipt: { execution: 'completed', effect: routes.foregroundEffect } });
    if (url.pathname.endsWith('/annotations') && init?.method === 'POST')
      return jsonResponse({ recorded: 1 });
    if (url.pathname.endsWith('/deliveries')) return jsonResponse({ deliveries: [] });
    return jsonResponse({ error: 'unmatched' }, 500);
  });
  return calls;
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('InteractionView', () => {
  function foregroundChoice() {
    const routes: TestRoutes = {
      transport: 'native-frame',
      mode: 'human',
      waitingOn: 'human_input',
      desktop: true,
      foregroundRef: 'handoff-desktop'
    };
    installFetchRoutes(routes);
    const { unmount } = render(
      <InteractionView
        resourceId="r1"
        resourceKind="computer"
        layout="workspace"
        onWorkflowHandback={vi.fn()}
      />
    );
    const choose = async () => {
      fireEvent.click(await screen.findByRole('button', { name: '实时接管' }));
      return screen.findByRole('menuitem', { name: '确认实时接管' });
    };
    const resumes = () =>
      fetchMock.mock.calls
        .filter(([url]) => String(url).endsWith('/resume'))
        .map(([, init]) => JSON.parse(String(init?.body)));
    return { routes, resumes, choose, unmount };
  }

  it('enables cross-application control only after fresh desktop confirmation', async () => {
    const { routes, resumes, choose } = foregroundChoice();
    routes.foregroundEffect = 'possible';
    const choice = await choose();
    expect(screen.getByText('允许智能体在前台跨应用操作')).toBeTruthy();
    expect(screen.getByText(/正在运行的任务可立即接管.*当前会话发送任务/)).toBeTruthy();
    expect(screen.getByText(/本次任务完成或你主动打断.*切换到其他应用或锁屏/)).toBeTruthy();
    expect(resumes()).toHaveLength(0);
    expect(screen.getByText(/移动鼠标或按键会立即中断接管，不会自动恢复/)).toBeTruthy();
    fireEvent.click(choice);
    await screen.findByText(/未能确认实时接管授权/);
    expect(resumes()).toHaveLength(0);
    expect(actionBodies()[0]).toMatchObject({
      controllerToken: 'tok-1',
      action: {
        kind: 'activate',
        target: { targetRef: routes.foregroundRef, observationId: 'obs-2', revision: 6 }
      }
    });
    routes.foregroundEffect = 'confirmed';
    fireEvent.click(await choose());
    await waitFor(() => expect(resumes()).toEqual([{ expectedFence: 3, desktopMode: 'realtime' }]));
    expect(actionBodies()[1]).toMatchObject({ action: { target: { observationId: 'obs-3' } } });
  });

  it('refuses a stale grant and keeps ordinary handoff in the background', async () => {
    const { routes, resumes, choose } = foregroundChoice();
    const choice = await choose();
    routes.foregroundRef = 'handoff-view-window-42-100';
    fireEvent.click(choice);
    await screen.findByText(/当前桌面无法实时接管/);
    expect(resumes()).toHaveLength(0);
    fireEvent.click(screen.getByText('后台协作'));
    await waitFor(() => expect(resumes()).toEqual([{ expectedFence: 3 }]));
    expect(actionBodies()).toHaveLength(0);
  });

  it('waits for the confirmation key to be released and cancels it if the window loses focus', async () => {
    const { routes, resumes, choose } = foregroundChoice();
    routes.foregroundEffect = 'confirmed';
    const enter = { key: 'Enter', keyCode: 13, which: 13 };
    fireEvent.keyDown(await choose(), enter);
    fireEvent.blur(window);
    fireEvent.keyUp(window, enter);
    const confirm = await choose();
    fireEvent.keyDown(confirm, enter);
    fireEvent.blur(confirm);
    expect(actionBodies()).toHaveLength(0);
    fireEvent.keyUp(window, enter);
    await waitFor(() => expect(resumes()).toEqual([{ expectedFence: 3, desktopMode: 'realtime' }]));
    expect(actionBodies()).toHaveLength(1);
  });

  it('blocks duplicate handoff and ignores foreground confirmation after the tab closes', async () => {
    const { resumes, choose, unmount } = foregroundChoice();
    const route = fetchMock.getMockImplementation()!;
    let finish!: (value: Response) => void;
    fetchMock.mockImplementation((input: unknown, init?: RequestInit) =>
      String(input).endsWith('/action')
        ? new Promise<Response>((resolve) => {
            finish = resolve;
          })
        : route(input, init)
    );
    fireEvent.click(await choose());
    await waitFor(() => expect(actionBodies()).toHaveLength(1));
    fireEvent.click(screen.getByText('后台协作'));
    unmount();
    await act(async () =>
      finish(jsonResponse({ receipt: { execution: 'completed', effect: 'confirmed' } }))
    );
    expect(resumes()).toHaveLength(0);
  });

  it('refreshes a physical interruption without resuming, then offers background handoff', async () => {
    const routes: TestRoutes = {
      transport: 'native-frame',
      mode: 'agent',
      waitingOn: 'agent_step',
      desktop: true,
      desktopMode: 'realtime',
      agentHasControl: true,
      foregroundRef: 'handoff-desktop'
    };
    const calls = installFetchRoutes(routes);
    render(<InteractionView resourceId="r1" resourceKind="computer" layout="workspace" />);
    expect(await screen.findByRole('button', { name: '立即中断' })).toBeTruthy();
    expect(screen.getByText(/实时接管中/)).toBeTruthy();
    routes.desktopMode = 'interrupted';
    await screen.findByText(/实时接管已中断/, {}, { timeout: 4000 });
    expect(calls.some((call) => /\/(observe|action|resume)$/.test(call))).toBe(false);
    routes.mode = 'human';
    routes.waitingOn = 'human_input';
    routes.fence = 4;
    fireEvent.click(screen.getByRole('button', { name: '接管' }));
    await screen.findByRole('button', { name: '实时接管' });
    routes.mode = 'agent';
    routes.waitingOn = 'nothing';
    routes.desktopMode = 'background';
    routes.agentHasControl = false;
    routes.fence = 5;
    fireEvent.click(screen.getByRole('button', { name: '后台协作' }));
    await screen.findByText('后台协作，等待任务');
    expect(screen.getByText('智能体开始操作后，这里会显示实时画面。')).toBeTruthy();
    expect(actionBodies()).toHaveLength(0);
    const resume = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/resume'));
    expect(JSON.parse(String(resume?.[1]?.body))).toEqual({ expectedFence: 4 });
  });

  it.each([
    ['ready', '取消等待'],
    ['realtime', '立即中断']
  ] as const)(
    'stops %s through the same takeover endpoint without disconnecting',
    async (mode, label) => {
      const routes: TestRoutes = {
        transport: 'native-frame',
        mode: 'agent',
        waitingOn: mode === 'ready' ? 'nothing' : 'agent_step',
        desktop: true,
        desktopMode: mode,
        agentHasControl: mode === 'realtime',
        foregroundRef: 'handoff-desktop'
      };
      const calls = installFetchRoutes(routes);
      render(<InteractionView resourceId="r1" resourceKind="computer" layout="workspace" />);
      const interrupt = await screen.findByRole('button', { name: label });
      if (mode === 'ready') {
        expect(screen.getByText(/实时接管待命，请在当前会话发送任务/)).toBeTruthy();
        expect(screen.getByText(/等待时切换到其他应用或锁屏会取消授权/)).toBeTruthy();
        expect(screen.queryByText(/实时接管中/)).toBeNull();
        expect(screen.queryByRole('button', { name: '立即中断' })).toBeNull();
      }
      routes.mode = 'human';
      routes.waitingOn = 'human_input';
      routes.fence = 4;
      fireEvent.click(interrupt);
      await screen.findByRole('button', { name: '后台协作' });
      expect(calls).toContain('POST /api/v1/interactions/r1/takeover');
      expect(calls.some((call) => /\/(stop|action|resume)$/.test(call))).toBe(false);
    }
  );

  it('keeps a background conflict paused until the user takes control', async () => {
    const calls = installFetchRoutes({
      transport: 'native-frame',
      mode: 'agent',
      waitingOn: 'human_input',
      desktop: true,
      desktopMode: 'blocked'
    });
    render(<InteractionView resourceId="r1" resourceKind="computer" layout="workspace" />);
    await screen.findByText(/后台协作已暂停/);
    expect(screen.queryByText('代理执行中')).toBeNull();
    expect(screen.getByRole('button', { name: '接管' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '实时接管' })).toBeNull();
    expect(calls.some((call) => /\/(observe|action|resume)$/.test(call))).toBe(false);
  });

  it('closes desktop preview while the window is hidden and reconnects without stopping the resource', async () => {
    const calls = installFetchRoutes({
      transport: 'native-frame',
      mode: 'human',
      waitingOn: 'human_input',
      desktop: true
    });
    render(<InteractionView resourceId="r1" layout="workspace" resourceKind="computer" />);
    await openWorkspaceFrame('应用实时画面');
    try {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      fireEvent(document, new Event('visibilitychange'));
      await waitFor(() =>
        expect(FakeWebSocket.instances[0]?.readyState).toBe(FakeWebSocket.CLOSED)
      );
      expect(screen.queryByRole('img', { name: '应用实时画面' })).toBeNull();
    } finally {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      fireEvent(document, new Event('visibilitychange'));
    }
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    expect(calls).not.toContain('POST /api/v1/interactions/r1/stop');
  });
  it('drags within the desktop frame that was actually painted, without a following click', async () => {
    installFetchRoutes({
      transport: 'native-frame',
      mode: 'human',
      waitingOn: 'human_input',
      desktop: true
    });
    render(<InteractionView resourceId="r1" layout="workspace" resourceKind="computer" />);
    const image = await openWorkspaceFrame('应用实时画面');
    const start = { isPrimary: true, pointerId: 7, button: 0, clientX: 30, clientY: 50 };
    fireEvent.pointerDown(image, start);
    await act(async () => workspaceFrame(2, 6, 'new', 'image/jpeg'));
    fireEvent.pointerUp(image, { ...start, clientX: 90 });
    fireEvent.click(image);
    await waitFor(() =>
      expect(actionBodies().map((b) => b.action)).toMatchObject([
        {
          kind: 'drag',
          frameRef: 'frame-1',
          target: { targetRef: 'desktop' },
          from: { x: 30, y: 50 },
          to: { x: 90, y: 50 }
        }
      ])
    );
  });
  it('switches an attached desktop using its observed targets and hands control back without stopping apps', async () => {
    const routes: TestRoutes = {
      transport: 'native-frame',
      mode: 'human',
      waitingOn: 'human_input',
      desktop: true
    };
    const calls = installFetchRoutes(routes);
    render(<InteractionView resourceId="r1" resourceKind="computer" layout="workspace" active />);
    fireEvent.click(await screen.findByText('切换显示器或窗口'));
    expect(screen.queryByRole('button', { name: '实时接管' })).toBeNull();
    fireEvent.click(await screen.findByText('Open fixture'));
    await waitFor(() => expect(calls).toContain('POST /api/v1/interactions/r1/action'));
    const action = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/action'));
    expect(JSON.parse(String((action?.[1] as RequestInit).body))).toMatchObject({
      action: {
        kind: 'activate',
        target: { targetRef: 'view-window-42-99', observationId: 'obs-1', revision: 6 }
      }
    });
    routes.mode = 'agent';
    routes.waitingOn = 'nothing';
    fireEvent.click(screen.getByText('后台协作'));
    await screen.findByText('接管');
    expect(calls).toContain('POST /api/v1/interactions/r1/resume');
    expect(screen.queryByText('停止应用')).toBeNull();
    fireEvent.click(screen.getByText('断开桌面'));
    await waitFor(() => expect(calls).toContain('POST /api/v1/interactions/r1/stop'));
  });
  it.each(['agent', 'human'] as const)(
    'locates a background page only with human control (%s)',
    async (mode) => {
      installFetchRoutes({
        transport: 'none',
        mode,
        waitingOn: mode === 'human' ? 'human_input' : 'agent_step'
      });
      const route = fetchMock.getMockImplementation()!;
      const target = {
        observationId: 'background-page',
        targetRef: 'page:background',
        revision: 7
      };
      fetchMock.mockImplementation((input: unknown, init?: RequestInit) =>
        String(input).endsWith('/navigation') && init?.method !== 'POST'
          ? Promise.resolve(
              jsonResponse({
                url: 'https://example.test/',
                title: 'Current page',
                tabs: [
                  {
                    targetRef: 'page:current',
                    title: 'Current page',
                    url: 'https://example.test/',
                    active: true
                  },
                  {
                    target,
                    targetRef: target.targetRef,
                    title: 'Background video',
                    url: 'https://example.test/video',
                    active: false
                  }
                ]
              })
            )
          : route(input, init)
      );
      render(
        <InteractionView
          resourceId="r1"
          resourceKind="browser"
          layout="workspace"
          locatePage={{ id: 'background-page', key: 'visit-one' }}
        />
      );
      await waitFor(() =>
        expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith('/navigation'))).toBe(
          true
        )
      );
      await act(async () => {});
      if (mode === 'human') {
        await waitFor(() => expect(actionBodies()).toHaveLength(1));
        expect(actionBodies()[0]).toMatchObject({ action: { kind: 'switch_page', target } });
      } else {
        expect(actionBodies()).toHaveLength(0);
      }
      expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith('/takeover'))).toBe(
        false
      );
    }
  );

  it('连接三 lane：watch 凭票入场，帧元数据可见且逐帧 ack', async () => {
    const calls = installFetchRoutes({
      transport: 'cdp-screencast',
      mode: 'agent',
      waitingOn: 'agent_step'
    });
    render(<InteractionView resourceId="r1" />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.serverOpen();
      socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
      socket.receive({
        wireVersion: 1,
        lane: 'view',
        resourceId: 'r1',
        frameId: 3,
        revision: 4,
        dataRef: 'att-3',
        mimeType: 'image/png',
        byteSize: 512,
        capturedAt: '2026-10-14T00:00:00Z'
      });
    });

    await waitFor(() => expect(screen.getByText(/#3（rev 4，512 B/)).toBeTruthy());
    expect(screen.getByText('att-3')).toBeTruthy();
    const sent = socket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
    expect(sent[0]).toMatchObject({ lane: 'watch', ticketRef: 'ticket-1' });
    expect(sent.at(-1)).toEqual({ wireVersion: 1, lane: 'ack', resourceId: 'r1', upToFrameId: 3 });
    // 协商先于连接：state → observe → view → WSS（交付索引独立加载）。
    expect(calls.filter((call) => !call.endsWith('/deliveries'))).toEqual([
      'GET /api/v1/interactions/r1/state',
      'GET /api/v1/interactions/r1/observe',
      'POST /api/v1/interactions/r1/view'
    ]);
    expect(calls).toContain('GET /api/v1/interactions/r1/deliveries');
    // 帧像素经属主帧端点渲染（lane 只带 dataRef 元数据）。
    const image = screen.getByRole('img', { name: '交互画面第 3 帧' }) as HTMLImageElement;
    expect(image.src).toBe('http://localhost/api/v1/interactions/r1/frames/att-3');
    // 观察目标进入选择器（真实观察，不再恒空）。
    expect(screen.getByLabelText(/提交/)).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('代理执行中');
  });

  it('transport none 时如实呈现“无画面传输”，不建连接', async () => {
    installFetchRoutes({ transport: 'none', mode: 'agent', waitingOn: 'agent_step' });
    render(<InteractionView resourceId="r1" />);
    await waitFor(() => expect(screen.getByText('无画面传输')).toBeTruthy());
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(
      screen.getByText('正在等待画面。如果资源已停止，可从工作区打开其他页面或桌面。')
    ).toBeTruthy();
  });

  it('画面连接被关闭时用中文说明原因，而不是透出服务端的英文关闭原因', async () => {
    installFetchRoutes({ transport: 'cdp-screencast', mode: 'agent', waitingOn: 'nothing' });
    render(<InteractionView resourceId="r1" />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.serverOpen();
      socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
      socket.onclose?.({ code: 4001, reason: 'fence moved; renegotiate the view ticket' });
    });
    expect(await screen.findByText('控制权已改变，请重新连接画面。')).toBeTruthy();
    expect(screen.queryByText(/fence moved|renegotiate/)).toBeNull();
  });

  it('人工接管取控制器令牌，交还后回到代理态', async () => {
    const routes = {
      transport: 'none',
      mode: 'agent' as 'agent' | 'human',
      waitingOn: 'agent_step' as TestRoutes['waitingOn']
    };
    const calls = installFetchRoutes(routes);
    render(<InteractionView resourceId="r1" />);
    await waitFor(() => expect(screen.getByText('无画面传输')).toBeTruthy());

    routes.mode = 'human';
    routes.waitingOn = 'human_input';
    fireEvent.click(screen.getByRole('button', { name: '人工接管' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '交还代理' })).toBeTruthy());
    expect(calls).toContain('POST /api/v1/interactions/r1/takeover');
    expect(calls).toContain('POST /api/v1/interactions/r1/controller-token');
    expect(screen.getByRole('status').textContent).toBe('人工接管中，等待输入');

    routes.mode = 'agent';
    routes.waitingOn = 'agent_step';
    fireEvent.click(screen.getByRole('button', { name: '交还代理' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '人工接管' })).toBeTruthy());
    expect(calls).toContain('POST /api/v1/interactions/r1/resume');
    expect(screen.getByRole('listitem', { current: 'step' }).textContent).toBe('交还代理');
  });

  it('continues the bound installation after the operator returns the page', async () => {
    const continuation = { sessionId: 's1', installationId: 'p1', controlVersion: 2 };
    installFetchRoutes({
      transport: 'none',
      mode: 'human',
      waitingOn: 'human_input',
      continuation
    });
    const resumeWorkflow = vi.fn().mockResolvedValue(undefined);
    render(<InteractionView resourceId="r1" onWorkflowHandback={resumeWorkflow} />);
    fireEvent.click(await screen.findByRole('button', { name: '交还代理' }));
    await waitFor(() => expect(resumeWorkflow).toHaveBeenCalledWith(continuation));
  });

  it('retries a workflow handback with the original controller fence after observation fails', async () => {
    const continuation = { sessionId: 's1', installationId: 'p1', controlVersion: 2 };
    installFetchRoutes({
      transport: 'none',
      mode: 'human',
      waitingOn: 'human_input',
      continuation,
      handbackObservationFails: true
    });
    const resumeWorkflow = vi.fn().mockResolvedValue(undefined);
    render(<InteractionView resourceId="r1" onWorkflowHandback={resumeWorkflow} />);
    fireEvent.click(await screen.findByRole('button', { name: '交还代理' }));
    const retry = await screen.findByRole('button', { name: '重试交还' });
    expect(resumeWorkflow).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await waitFor(() => expect(resumeWorkflow).toHaveBeenCalledExactlyOnceWith(continuation));
    expect(
      fetchMock.mock.calls
        .filter(([url]) => String(url).endsWith('/resume?workflow=true'))
        .map(([, init]) => JSON.parse(String(init?.body)))
    ).toEqual([{ expectedFence: 3 }, { expectedFence: 3 }]);
    expect(screen.queryByRole('button', { name: '重试交还' })).toBeNull();
  });

  it('Esc 是键盘停止入口，携带 client_stop 原因', async () => {
    const routes: TestRoutes = { transport: 'none', mode: 'human', waitingOn: 'human_input' };
    installFetchRoutes(routes);
    render(<InteractionView resourceId="r1" />);
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('人工接管中，等待输入')
    );

    fireEvent.keyDown(screen.getByRole('region', { name: '交互控制' }), { key: 'Escape' });
    await waitFor(() => expect(callsOfStopBody()).toEqual([{ reason: 'client_stop' }]));
  });

  it('人工接管后点击画面：按帧尺寸换算逻辑坐标提交 pointer 动作', async () => {
    const routes: TestRoutes = { transport: 'cdp-screencast', mode: 'agent', waitingOn: 'nothing' };
    installFetchRoutes(routes);
    render(<InteractionView resourceId="r1" />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.serverOpen();
      socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
      socket.receive({
        wireVersion: 1,
        lane: 'view',
        resourceId: 'r1',
        frameId: 5,
        revision: 6,
        dataRef: 'att-5',
        mimeType: 'image/jpeg',
        byteSize: 256,
        frameRef: 'cdp:r1:5',
        transform: {
          transformRevision: 6,
          origin: { x: 0, y: 0 },
          scale: 0.5,
          rotation: '0',
          capturedWidthPx: 400,
          capturedHeightPx: 300,
          logicalWidth: 800,
          logicalHeight: 600
        },
        capturedAt: '2026-10-14T00:00:00Z'
      });
    });
    const image = (await waitFor(() =>
      screen.getByRole('img', { name: '交互画面第 5 帧' })
    )) as HTMLImageElement;

    // 未接管时点击画面：诚实提示，不发动作。
    fireEvent.click(image);
    await waitFor(() => expect(screen.getByText('未接管：点击操作需要先人工接管。')).toBeTruthy());

    routes.mode = 'human';
    routes.waitingOn = 'human_input';
    fireEvent.click(screen.getByRole('button', { name: '人工接管' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '交还代理' })).toBeTruthy());

    // 显示 400×300，逻辑 800×600：点击 (100, 75) → 逻辑 (200, 150)。
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 400,
      bottom: 300,
      width: 400,
      height: 300,
      toJSON: () => ({})
    } as DOMRect);
    fireEvent.click(image, { clientX: 100, clientY: 75 });
    rectSpy.mockRestore();

    await waitFor(() => expect(actionBodies()).toHaveLength(1));
    expect(actionBodies()[0]).toMatchObject({
      controllerToken: 'tok-1',
      action: {
        kind: 'pointer',
        target: { observationId: 'obs-1', targetRef: 'dom:any', revision: 6 },
        frameRef: 'cdp:r1:5',
        transformRevision: 6,
        x: 200,
        y: 150,
        action: 'click'
      }
    });
    expect(await screen.findByText('执行结果：已完成')).toBeTruthy();
  });

  it('names a refused human action in the UI language instead of showing the raw refusal code', async () => {
    const routes: TestRoutes = { transport: 'cdp-screencast', mode: 'agent', waitingOn: 'nothing' };
    installFetchRoutes(routes);
    const route = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input: unknown, init?: RequestInit) =>
      String(input).endsWith('/action')
        ? Promise.resolve(
            jsonResponse({
              refused: {
                at: 'control_boundary',
                code: 'fence_stale',
                message: 'resource is no longer controllable'
              }
            })
          )
        : route(input, init)
    );
    render(<InteractionView resourceId="r1" />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.serverOpen();
      socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
      socket.receive({
        wireVersion: 1,
        lane: 'view',
        resourceId: 'r1',
        frameId: 5,
        revision: 6,
        dataRef: 'att-5',
        mimeType: 'image/jpeg',
        byteSize: 256,
        frameRef: 'cdp:r1:5',
        transform: {
          transformRevision: 6,
          origin: { x: 0, y: 0 },
          scale: 0.5,
          rotation: '0',
          capturedWidthPx: 400,
          capturedHeightPx: 300,
          logicalWidth: 800,
          logicalHeight: 600
        },
        capturedAt: '2026-10-14T00:00:00Z'
      });
    });
    const image = (await waitFor(() =>
      screen.getByRole('img', { name: '交互画面第 5 帧' })
    )) as HTMLImageElement;
    routes.mode = 'human';
    routes.waitingOn = 'human_input';
    fireEvent.click(screen.getByRole('button', { name: '人工接管' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '交还代理' })).toBeTruthy());
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 400,
      bottom: 300,
      width: 400,
      height: 300,
      toJSON: () => ({})
    } as DOMRect);
    fireEvent.click(image, { clientX: 100, clientY: 75 });
    expect(await screen.findByText('被拒绝：控制权已改变，请重新接管。')).toBeTruthy();
    expect(screen.queryByText(/fence_stale|no longer controllable/)).toBeNull();
  });

  it('④-4 位置标注：接管态下画面点击改为捕获像素位置，二拍确认记录 image ref', async () => {
    const routes: TestRoutes = { transport: 'cdp-screencast', mode: 'agent', waitingOn: 'nothing' };
    installFetchRoutes(routes);
    const onAnnotate = vi.fn();
    render(<InteractionView resourceId="r1" onAnnotate={onAnnotate} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.serverOpen();
      socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
      socket.receive({
        wireVersion: 1,
        lane: 'view',
        resourceId: 'r1',
        frameId: 5,
        revision: 6,
        dataRef: 'att-5',
        mimeType: 'image/jpeg',
        byteSize: 256,
        frameRef: 'cdp:r1:5',
        transform: {
          transformRevision: 6,
          origin: { x: 0, y: 0 },
          scale: 0.5,
          rotation: '0',
          capturedWidthPx: 400,
          capturedHeightPx: 300,
          logicalWidth: 800,
          logicalHeight: 600
        },
        capturedAt: '2026-10-14T00:00:00Z'
      });
    });
    const image = (await waitFor(() =>
      screen.getByRole('img', { name: '交互画面第 5 帧' })
    )) as HTMLImageElement;

    // 位置标注不需要接管——但模式开启时即便已接管，画面点击也不执行动作。
    routes.mode = 'human';
    routes.waitingOn = 'human_input';
    fireEvent.click(screen.getByRole('button', { name: '人工接管' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '交还代理' })).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '标注画面位置' }));
    expect(screen.getByText('点击画面选择位置（只标注，不执行动作，无需接管）。')).toBeTruthy();

    // 显示 400×300，逻辑 800×600：点击 (100, 75) → 逻辑 (200, 150)。
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 400,
      bottom: 300,
      width: 400,
      height: 300,
      toJSON: () => ({})
    } as DOMRect);
    fireEvent.click(image, { clientX: 100, clientY: 75 });
    rectSpy.mockRestore();

    // 模式优先于执行：不提交 pointer 动作，只捕获待确认位置。
    await waitFor(() =>
      expect(screen.getByText(/已选画面位置 \(200, 150\)——填写说明后标记给智能体。/)).toBeTruthy()
    );
    expect(actionBodies()).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('标注说明'), { target: { value: '轮播图第 3 张' } });
    fireEvent.click(screen.getByRole('button', { name: '标记给智能体' }));

    await waitFor(() => expect(onAnnotate).toHaveBeenCalledTimes(1));
    expect(onAnnotate).toHaveBeenCalledWith({
      resourceId: 'r1',
      targetRef: 'image:x=200,y=150',
      observationId: 'obs-1',
      revision: 6,
      transformRevision: 6,
      note: '轮播图第 3 张',
      targetName: '画面位置 (200, 150)'
    });
    const body = fetchMock.mock.calls
      .filter(([input]) => String(input).includes('/annotations'))
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
    expect(body[0]).toEqual({
      annotations: [
        {
          targetRef: 'image:x=200,y=150',
          observationId: 'obs-1',
          revision: 6,
          note: '轮播图第 3 张',
          transformRevision: 6
        }
      ]
    });
    expect(screen.getByText('已记录标注：画面位置 (200, 150)')).toBeTruthy();
    // 单次手势语义：记录成功后退出位置标注模式。
    await waitFor(() => expect(screen.getByRole('button', { name: '标注画面位置' })).toBeTruthy());
  });

  it('④-4 位置标注：点选后几何纪元变化即失效，如实拒绝不落记录', async () => {
    const routes: TestRoutes = { transport: 'cdp-screencast', mode: 'agent', waitingOn: 'nothing' };
    installFetchRoutes(routes);
    render(<InteractionView resourceId="r1" onAnnotate={() => {}} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    const frameWith = (frameId: number, transformRevision: number) => ({
      wireVersion: 1,
      lane: 'view',
      resourceId: 'r1',
      frameId,
      revision: 6,
      dataRef: `att-${frameId}`,
      mimeType: 'image/jpeg',
      byteSize: 256,
      frameRef: `cdp:r1:${frameId}`,
      transform: {
        transformRevision,
        origin: { x: 0, y: 0 },
        scale: 0.5,
        rotation: '0',
        capturedWidthPx: 400,
        capturedHeightPx: 300,
        logicalWidth: 800,
        logicalHeight: 600
      },
      capturedAt: '2026-10-14T00:00:00Z'
    });
    await act(async () => {
      socket.serverOpen();
      socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
      socket.receive(frameWith(5, 6));
    });
    const image = (await waitFor(() =>
      screen.getByRole('img', { name: '交互画面第 5 帧' })
    )) as HTMLImageElement;

    fireEvent.click(screen.getByRole('button', { name: '标注画面位置' }));
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 400,
      bottom: 300,
      width: 400,
      height: 300,
      toJSON: () => ({})
    } as DOMRect);
    fireEvent.click(image, { clientX: 100, clientY: 75 });

    // 点选后窗口尺寸变化（transformRevision 6 → 7）：坐标已错位。
    await act(async () => {
      socket.receive(frameWith(6, 7));
    });
    fireEvent.click(screen.getByRole('button', { name: '标记给智能体' }));
    rectSpy.mockRestore();

    await waitFor(() =>
      expect(
        screen.getByText('画面尺寸或拓扑已变化，位置标注未记录——请重新点选位置。')
      ).toBeTruthy()
    );
    const annotationPosts = fetchMock.mock.calls.filter(([input]) =>
      String(input).includes('/annotations')
    );
    expect(annotationPosts).toHaveLength(0);
    // 模式保持开启且待选位置已清空——直接重新点选即可。
    expect(screen.getByText('点击画面选择位置（只标注，不执行动作，无需接管）。')).toBeTruthy();
    expect(screen.getByRole('button', { name: '退出位置标注' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '标记给智能体' })).toHaveProperty('disabled', true);
  });

  it('标注手势：记录绑定观察 revision 的标记并上抛宿主（无帧则不带变换纪元）', async () => {
    const calls = installFetchRoutes({ transport: 'none', mode: 'agent', waitingOn: 'nothing' });
    const onAnnotate = vi.fn();
    render(<InteractionView resourceId="r1" onAnnotate={onAnnotate} />);
    await waitFor(() => expect(screen.getByText('无画面传输')).toBeTruthy());

    fireEvent.click(screen.getByLabelText(/提交/));
    fireEvent.change(screen.getByLabelText('标注说明'), { target: { value: '确认按钮' } });
    fireEvent.click(screen.getByRole('button', { name: '标记给智能体' }));

    await waitFor(() => expect(onAnnotate).toHaveBeenCalledTimes(1));
    expect(onAnnotate).toHaveBeenCalledWith({
      resourceId: 'r1',
      targetRef: 'dom:btn',
      observationId: 'obs-1',
      revision: 6,
      note: '确认按钮',
      targetName: '提交'
    });
    expect(calls).toContain('POST /api/v1/interactions/r1/annotations');
    const body = fetchMock.mock.calls
      .filter(([input]) => String(input).includes('/annotations'))
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
    expect(body[0]).toEqual({
      annotations: [{ targetRef: 'dom:btn', observationId: 'obs-1', revision: 6, note: '确认按钮' }]
    });
    expect(screen.getByText('已记录标注：提交')).toBeTruthy();
  });

  it('preserves the annotation note when a stale observation requires another selection', async () => {
    installFetchRoutes({ transport: 'none', mode: 'agent', waitingOn: 'nothing' });
    const note = '这一步是最终提交，不要重复操作。';
    let rejected = false;
    fetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname.endsWith('/annotations') && init?.method === 'POST') {
        if (rejected) return jsonResponse({});
        rejected = true;
        return jsonResponse(
          {
            error: {
              code: 'observation_stale',
              message: '页面已变化。',
              detail: { currentRevision: 7 }
            }
          },
          409
        );
      }
      if (url.pathname.endsWith('/state'))
        return jsonResponse({
          resourceId: 'r1',
          controlMode: 'agent',
          controller: null,
          waitingOn: 'nothing',
          fence: 3,
          revision: 4,
          eventCursor: 'e1',
          lastFrameAt: null
        });
      if (url.pathname.endsWith('/observe'))
        return jsonResponse({
          observationId: rejected ? 'obs-2' : 'obs-1',
          resourceId: 'r1',
          activationId: 'a1',
          generation: 1,
          capturedAt: '2026-10-14T00:00:00Z',
          revision: 7,
          parts: [
            {
              mode: 'dom',
              nodes: [{ ref: rejected ? 'dom:btn-new' : 'dom:btn', role: 'button', name: '提交' }]
            }
          ]
        });
      if (url.pathname.endsWith('/view'))
        return jsonResponse({
          transport: 'none',
          ticketRef: 'ticket-1',
          expiresAt: '2026-10-14T01:00:00Z',
          presentationFeatures: []
        });
      return jsonResponse({ error: 'unmatched' }, 500);
    });
    const onAnnotate = vi.fn();
    render(<InteractionView resourceId="r1" onAnnotate={onAnnotate} />);
    await waitFor(() => expect(screen.getByText('无画面传输')).toBeTruthy());

    fireEvent.click(screen.getByLabelText(/提交/));
    fireEvent.change(screen.getByLabelText('标注说明'), { target: { value: note } });
    fireEvent.click(screen.getByRole('button', { name: '标记给智能体' }));

    await waitFor(() =>
      expect(screen.getByText('页面已变化，标注未记录——已重新观察，请重新选择目标。')).toBeTruthy()
    );
    expect(onAnnotate).not.toHaveBeenCalled();
    const observes = fetchMock.mock.calls.filter(([input]) => String(input).includes('/observe'));
    expect(observes.length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByLabelText(/提交/));
    expect(screen.getByLabelText('标注说明')).toHaveProperty('value', note);
    fireEvent.click(screen.getByRole('button', { name: '标记给智能体' }));
    await waitFor(() =>
      expect(onAnnotate).toHaveBeenCalledWith(
        expect.objectContaining({ targetRef: 'dom:btn-new', observationId: 'obs-2', note })
      )
    );
    expect(screen.getByLabelText('标注说明')).toHaveProperty('value', '');
  });

  it('交付文件列表：读取属主索引并呈现文件名与大小', async () => {
    installFetchRoutes({ transport: 'none', mode: 'agent', waitingOn: 'nothing' });
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname.endsWith('/deliveries'))
        return jsonResponse({
          deliveries: [
            {
              deliveryId: 'call-9',
              resourceId: 'r1',
              attachmentRef: 'att-f1',
              displayName: 'report.pdf',
              byteSize: 2048,
              createdAt: '2026-10-15T01:02:03Z'
            }
          ]
        });
      if (url.pathname.endsWith('/state'))
        return jsonResponse({
          resourceId: 'r1',
          controlMode: 'agent',
          controller: null,
          waitingOn: 'nothing',
          fence: 3,
          revision: 4,
          eventCursor: 'e1',
          lastFrameAt: null
        });
      if (url.pathname.endsWith('/observe'))
        return jsonResponse({ observationId: 'obs-1', revision: 6, parts: [] });
      if (url.pathname.endsWith('/view'))
        return jsonResponse({
          transport: 'none',
          ticketRef: 'ticket-1',
          expiresAt: '2026-10-14T01:00:00Z',
          presentationFeatures: []
        });
      return jsonResponse({ error: 'unmatched' }, 500);
    });
    render(<InteractionView resourceId="r1" />);
    await waitFor(() => expect(screen.getByText('report.pdf · 2.0 KB')).toBeTruthy());
  });
});

function actionBodies(): Array<Record<string, unknown>> {
  return fetchMock.mock.calls
    .filter(([input]) => String(input).includes('/action'))
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
}

function callsOfStopBody(): Array<{ reason: string }> {
  return fetchMock.mock.calls
    .filter(([input]) => String(input).includes('/stop'))
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { reason: string });
}

it('resource tabs expose a browser surface without diagnostic controls or an extra typing form', async () => {
  installFetchRoutes({ transport: 'none', mode: 'human', waitingOn: 'human_input' });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  await screen.findByRole('textbox', { name: '浏览器地址' });
  await waitFor(() => expect(screen.getByRole('button', { name: '更多操作' })).toBeTruthy());
  for (const name of ['重新观察', '重新连接画面', '释放控制', '停止（Esc）', '执行动作', '输入'])
    expect(screen.queryByRole('button', { name })).toBeNull();
  expect(screen.queryByText('目标操作与标注')).toBeNull();
  expect(screen.queryByText('连接详情')).toBeNull();
  fireEvent.keyDown(screen.getByRole('region', { name: '浏览器窗口' }), { key: 'Escape' });
  expect(callsOfStopBody()).toHaveLength(0);
});

it('switching tabs disconnects viewing without stopping the resource; returning renegotiates', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'agent', waitingOn: 'nothing' });
  const view = render(
    <InteractionView resourceId="r1" layout="workspace" resourceKind="browser" active />
  );
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  await act(async () => {
    FakeWebSocket.instances[0]!.serverOpen();
    FakeWebSocket.instances[0]!.receive({
      wireVersion: 1,
      lane: 'watch_result',
      resourceId: 'r1',
      admitted: true
    });
  });
  view.rerender(
    <InteractionView resourceId="r1" layout="workspace" resourceKind="browser" active={false} />
  );
  expect(FakeWebSocket.instances[0]!.readyState).toBe(FakeWebSocket.CLOSED);
  expect(callsOfStopBody()).toHaveLength(0);
  view.rerender(
    <InteractionView resourceId="r1" layout="workspace" resourceKind="browser" active />
  );
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
  expect(callsOfStopBody()).toHaveLength(0);
});

it('browser toolbar uses server history facts and sends authenticated commands', async () => {
  installFetchRoutes({ transport: 'none', mode: 'human', waitingOn: 'human_input' });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  const back = await screen.findByRole('button', { name: '后退' });
  await waitFor(() => expect((back as HTMLButtonElement).disabled).toBe(false));
  expect((screen.getByRole('button', { name: '前进' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(back);
  await waitFor(() =>
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url).endsWith('/navigation') &&
          JSON.parse(String((init as RequestInit)?.body || '{}')).command === 'back'
      )
    ).toBe(true)
  );
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '刷新' }) as HTMLButtonElement).disabled).toBe(false)
  );
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await waitFor(() =>
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url).endsWith('/navigation') &&
          JSON.parse(String((init as RequestInit)?.body || '{}')).command === 'reload'
      )
    ).toBe(true)
  );
});

it('retains the last frame read-only while reconnecting and clears it on revoked access', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  const title = vi.fn();
  const view = render(
    <InteractionView
      resourceId="r1"
      layout="workspace"
      resourceKind="browser"
      onTitle={title}
      active
    />
  );
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  await act(async () => {
    const socket = FakeWebSocket.instances[0]!;
    socket.serverOpen();
    socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
    socket.receive({
      wireVersion: 1,
      lane: 'view',
      resourceId: 'r1',
      frameId: 3,
      revision: 4,
      dataRef: 'att-3',
      mimeType: 'image/png',
      byteSize: 512,
      capturedAt: '2026-10-14T00:00:00Z'
    });
  });
  const img = screen.getByRole('img', { name: '网页实时画面' });
  expect(img.tabIndex).toBe(0);
  await waitFor(() => expect(title).toHaveBeenCalledWith('Example'));
  view.rerender(
    <InteractionView resourceId="r1" layout="workspace" resourceKind="browser" active={false} />
  );
  view.rerender(
    <InteractionView resourceId="r1" layout="workspace" resourceKind="browser" active />
  );
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
  expect(screen.getByRole('img', { name: '网页实时画面' })).toBe(img);
  expect(img.tabIndex).toBe(-1);
  fireEvent.click(img);
  expect(actionBodies()).toHaveLength(0);
  await act(async () => FakeWebSocket.instances[1]!.onclose?.({ code: 4003, reason: 'revoked' }));
  expect(screen.queryByRole('img', { name: '网页实时画面' })).toBeNull();
});

it('reopens the saved address when its browser resource is gone', async () => {
  installFetchRoutes({ transport: 'none', mode: 'human', waitingOn: 'human_input' });
  const route = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) =>
    String(input).endsWith('/navigation')
      ? Promise.resolve(jsonResponse({ error: 'browser_session_missing' }, 404))
      : route(input, init)
  );
  const reopen = vi.fn().mockResolvedValue(undefined);
  render(
    <InteractionView
      resourceId="r1"
      layout="workspace"
      resourceKind="browser"
      initialAddress="https://example.test/saved"
      onReopen={reopen}
    />
  );
  fireEvent.click(await screen.findByRole('button', { name: '重新打开网页' }));
  await waitFor(() => expect(reopen).toHaveBeenCalledWith('https://example.test/saved'));
});

function workspaceFrame(
  frameId: number,
  revision: number,
  dataRef: string,
  mimeType = 'image/png'
) {
  FakeWebSocket.instances[0]!.receive({
    wireVersion: 1,
    lane: 'view',
    resourceId: 'r1',
    frameId,
    revision,
    dataRef,
    mimeType,
    byteSize: 512,
    frameRef: `frame-${frameId}`,
    transform: { transformRevision: revision, logicalWidth: 800, logicalHeight: 600 },
    capturedAt: '2026-10-14T00:00:00Z'
  });
}

async function openWorkspaceFrame(label = '网页实时画面') {
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  await act(async () => {
    const socket = FakeWebSocket.instances[0]!;
    socket.serverOpen();
    socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
    workspaceFrame(1, 6, 'att-1');
  });
  const image = screen.getByRole('img', { name: label });
  fireEvent.load(image);
  vi.spyOn(image, 'getBoundingClientRect').mockReturnValue({
    left: 0,
    top: 0,
    width: 800,
    height: 600
  } as DOMRect);
  return image;
}

it('shows how to take control when a viewer clicks the browser', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'agent', waitingOn: 'nothing' });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  fireEvent.click(await openWorkspaceFrame());
  expect(screen.getByRole('alert').textContent).toBe('请先点击“接管”，再操作网页。');
  expect(actionBodies()).toHaveLength(0);
});

it('floats the agent status and takeover button over the page, not in the toolbar', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'agent', waitingOn: 'agent_step' });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  await openWorkspaceFrame();
  const card = screen.getByRole('group', { name: '浏览器控制' });
  expect(card.dataset.mode).toBe('agent');
  expect(within(card).getByRole('status').textContent).toBe('智能体操作中');
  const takeover = within(card).getByRole('button', { name: '接管' });
  expect(
    screen
      .getByRole('navigation', { name: '浏览器导航' })
      .closest('.workspace-browser-toolbar')
      ?.contains(takeover)
  ).toBe(false);
});

it('collapses the floating card to the handback button once the human holds control', async () => {
  const routes: TestRoutes = {
    transport: 'cdp-screencast',
    mode: 'agent',
    waitingOn: 'agent_step'
  };
  installFetchRoutes(routes);
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  await openWorkspaceFrame();
  const card = screen.getByRole('group', { name: '浏览器控制' });

  routes.mode = 'human';
  routes.waitingOn = 'human_input';
  fireEvent.click(within(card).getByRole('button', { name: '接管' }));
  const handback = await within(card).findByRole('button', { name: '交还给智能体' });
  expect(card.dataset.mode).toBe('human');
  expect(within(card).queryByRole('status')).toBeNull();
  expect(within(card).queryByRole('button', { name: '接管' })).toBeNull();
  expect(handback.querySelector('.workspace-browser-handoff-label')).toBeNull();
});

it('refreshes the agent pointer on the first motion paint and keeps one request per burst', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'agent', waitingOn: 'nothing' });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  await openWorkspaceFrame();
  const reads = () =>
    fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/navigation')).length;
  const before = reads();
  await act(async () => workspaceFrame(2, 6, 'agent-click', 'image/jpeg'));
  expect(reads()).toBe(before + 1);
  await act(async () => workspaceFrame(3, 6, 'agent-scroll', 'image/jpeg'));
  expect(reads()).toBe(before + 1);
});

it('finishes an in-flight drag image and skips superseded frames even after a failed download', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  const image = await openWorkspaceFrame();
  const pointer = { isPrimary: true, pointerId: 3, button: 0, clientX: 50, clientY: 50 };
  fireEvent.pointerDown(image, pointer);
  fireEvent.pointerMove(image, { ...pointer, clientX: 80 });
  await waitFor(() => expect(actionBodies()).toHaveLength(1));
  for (const id of [2, 3, 4])
    await act(async () => workspaceFrame(id, 6, 'att-' + id, 'image/jpeg'));
  expect(image.getAttribute('src')).toContain('att-2');
  fireEvent.load(image);
  expect(image.getAttribute('src')).toContain('att-2');
  await waitFor(() => expect(image.getAttribute('src')).toContain('att-4'));
  await act(async () => workspaceFrame(5, 6, 'att-5', 'image/jpeg'));
  fireEvent.error(image);
  expect(image.getAttribute('src')).toContain('att-5');
  await act(async () => workspaceFrame(6, 7, 'new-page'));
  expect(image.getAttribute('src')).toContain('new-page');
});

it('uses the latest mouse position when the initial page observation takes time', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  const route = fetchMock.getMockImplementation()!;
  let reads = 0;
  let ready!: () => void;
  const waiting = new Promise<void>((resolve) => {
    ready = resolve;
  });
  fetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
    if (String(input).includes('/observe?')) {
      if (++reads === 1) return jsonResponse({ error: 'document loading' }, 503);
      await waiting;
    }
    return route(input, init);
  });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  const image = await openWorkspaceFrame();
  const point = { isPrimary: true, pointerId: 3, button: 0, clientX: 50, clientY: 50 };
  fireEvent.pointerDown(image, point);
  fireEvent.pointerMove(image, { ...point, clientX: 60 });
  await waitFor(() => expect(reads).toBe(2));
  fireEvent.pointerMove(image, { ...point, clientX: 110 });
  fireEvent.pointerMove(image, { ...point, clientX: 90 });
  expect(actionBodies()).toHaveLength(0);
  await act(async () => ready());
  await waitFor(() =>
    expect(actionBodies()[0]?.action).toMatchObject({
      stream: { phase: 'start' },
      from: { x: 50, y: 50 },
      to: { x: 90, y: 50 }
    })
  );
  fireEvent.pointerUp(image, { ...point, clientX: 90 });
  await waitFor(() =>
    expect(actionBodies().at(-1)?.action).toMatchObject({ stream: { phase: 'end' } })
  );
});

it('sends a held drag to the visible page before release, then ends once without a click', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  const image = await openWorkspaceFrame();
  vi.mocked(image.getBoundingClientRect).mockReturnValue({
    left: 10,
    top: 20,
    width: 400,
    height: 300
  } as DOMRect);
  const start = { isPrimary: true, pointerId: 7, button: 0, clientX: 30, clientY: 50 };
  const mid = { ...start, clientX: 130, clientY: 90 };
  const end = { ...start, clientX: 210, clientY: 170 };
  fireEvent.pointerDown(image, start);
  fireEvent.pointerMove(image, mid);
  const phases = () => actionBodies().map((b) => b.action);
  await waitFor(() =>
    expect(phases()).toMatchObject([
      {
        kind: 'drag',
        stream: { phase: 'start' },
        frameRef: 'frame-1',
        transformRevision: 6,
        from: { x: 40, y: 60 },
        to: { x: 240, y: 140 }
      }
    ])
  );
  fireEvent.pointerMove(image, end);
  await waitFor(() =>
    expect(phases().at(-1)).toMatchObject({ stream: { phase: 'move' }, to: { x: 400, y: 300 } })
  );
  fireEvent.pointerUp(image, end);
  fireEvent.click(image, end);
  await waitFor(() =>
    expect(phases()).toMatchObject([
      { stream: { phase: 'start' } },
      { stream: { phase: 'move' } },
      { stream: { phase: 'end' } }
    ])
  );
  expect(new Set(phases().map((a) => (a as { stream: { key: string } }).stream.key)).size).toBe(1);
});
it('keeps the final drop ahead of buffered moves while the press acknowledgement is delayed', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  const original = fetchMock.getMockImplementation()!;
  let acknowledge!: () => void;
  const delayed = new Promise<void>((resolve) => {
    acknowledge = resolve;
  });
  fetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
    if (
      String(input).endsWith('/action') &&
      JSON.parse(String(init?.body)).action.stream?.phase === 'start'
    )
      await delayed;
    return original(input, init);
  });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  const image = await openWorkspaceFrame();
  const point = { isPrimary: true, pointerId: 3, button: 0, clientX: 50, clientY: 50 };
  fireEvent.pointerDown(image, point);
  fireEvent.pointerMove(image, { ...point, clientX: 80 });
  await waitFor(() => expect(actionBodies()).toHaveLength(1));
  for (let x = 100; x <= 250; x += 10) fireEvent.pointerMove(image, { ...point, clientX: x });
  fireEvent.pointerUp(image, { ...point, clientX: 260 });
  expect(actionBodies()).toHaveLength(1);
  await act(async () => acknowledge());
  await waitFor(() =>
    expect(actionBodies().map((b) => b.action)).toMatchObject([
      { stream: { phase: 'start' } },
      { stream: { phase: 'end' }, to: { x: 260, y: 50 } }
    ])
  );
});

it.each(['cancel', 'resize', 'blur', 'outside'] as const)(
  'releases a held browser drag on %s without clicking the next frame',
  async (reason) => {
    installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
    render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
    const image = await openWorkspaceFrame();
    const start = { isPrimary: true, pointerId: 5, button: 0, clientX: 40, clientY: 60 };
    const moved = { ...start, clientX: 150 };
    fireEvent.pointerDown(image, start);
    fireEvent.pointerMove(image, moved);
    await waitFor(() => expect(actionBodies()).toHaveLength(1));
    if (reason === 'cancel') fireEvent.pointerCancel(image, moved);
    if (reason === 'blur') fireEvent.blur(window);
    if (reason === 'resize') await act(async () => workspaceFrame(2, 7, 'att-2'));
    fireEvent.pointerUp(image, reason === 'outside' ? { ...moved, clientX: 900 } : moved);
    fireEvent.click(image, moved);
    await waitFor(() =>
      expect(actionBodies().map((b) => b.action)).toMatchObject([
        { stream: { phase: 'start' } },
        { stream: { phase: 'cancel' } }
      ])
    );
  }
);
it('leaves host shortcuts uncancelled while forwarding focused browser editing keys', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  const image = await openWorkspaceFrame();
  const keyboard = screen.getByRole('textbox', { name: '页面键盘输入' });
  const host = vi.fn();
  window.addEventListener('keydown', host);
  try {
    for (const chord of [
      { key: 'a', altKey: true },
      { key: 'å', altKey: true },
      { key: 'k', ctrlKey: true },
      { key: 'r', metaKey: true },
      { key: 'F11' }
    ]) {
      expect(fireEvent.keyDown(keyboard, chord)).toBe(true);
    }
    expect(host).toHaveBeenCalledTimes(5);
    expect(fireEvent.wheel(image, { ctrlKey: true, clientX: 10, clientY: 10, deltaY: 10 })).toBe(
      true
    );
    expect(actionBodies()).toHaveLength(0);
    expect(fireEvent.keyDown(keyboard, { key: 'Tab' })).toBe(false);
    expect(fireEvent.keyDown(keyboard, { key: 'a', metaKey: true })).toBe(false);
    await waitFor(() =>
      expect(actionBodies().map((body) => body.action)).toMatchObject([
        { kind: 'key', keys: ['Tab'] },
        { kind: 'key', keys: ['Meta+a'] }
      ])
    );
  } finally {
    window.removeEventListener('keydown', host);
  }
});

it('lets observers change the local view and open the current link without touching the remote page', async () => {
  const calls = installFetchRoutes({
    transport: 'cdp-screencast',
    mode: 'agent',
    waitingOn: 'nothing'
  });
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  try {
    render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
    await openWorkspaceFrame();
    const menu = () => fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    menu();
    expect(
      (await screen.findByRole('menuitem', { name: '刷新网页' })).getAttribute('aria-disabled')
    ).toBe('true');
    fireEvent.click(screen.getByRole('menuitem', { name: '按原始大小查看' }));
    expect(screen.getByRole('region', { name: '画面' }).dataset.originalSize).toBe('true');
    menu();
    fireEvent.click(await screen.findByRole('menuitem', { name: '适应窗口' }));
    expect(screen.queryByRole('region', { name: '画面' })).toBeNull();
    menu();
    fireEvent.click(await screen.findByRole('menuitem', { name: '在新标签页中打开' }));
    expect(open).toHaveBeenCalledWith('https://example.test/', '_blank', 'noopener,noreferrer');
    expect(
      calls.filter((call) =>
        /^POST .*\/(takeover|resume|navigation|action|viewport|stop)$/.test(call)
      )
    ).toEqual([]);
  } finally {
    open.mockRestore();
  }
});

it('keeps human input disabled until the server confirms the interrupted action finished', async () => {
  const routes: TestRoutes = {
    transport: 'cdp-screencast',
    mode: 'human',
    waitingOn: 'agent_step'
  };
  installFetchRoutes(routes);
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  const image = await openWorkspaceFrame();
  expect(image.tabIndex).toBe(-1);
  expect(screen.getByText('正在等待先前操作结束，暂不可输入')).toBeTruthy();
  fireEvent.click(image);
  expect(actionBodies()).toHaveLength(0);
  routes.waitingOn = 'human_input';
  await waitFor(() => expect(image.tabIndex).toBe(0), { timeout: 3000 });
});

it('reports a rejected receipt and discards queued clicks instead of continuing', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  const route = fetchMock.getMockImplementation()!;
  let finish!: (value: Response) => void;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) =>
    String(input).endsWith('/action')
      ? new Promise<Response>((resolve) => {
          finish = resolve;
        })
      : route(input, init)
  );
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  const image = await openWorkspaceFrame();
  fireEvent.click(image);
  await waitFor(() => expect(actionBodies()).toHaveLength(1));
  fireEvent.click(image);
  await act(async () =>
    finish(
      jsonResponse({
        receipt: { execution: 'rejected', errorCode: 'observation_stale', errorDetail: 'stale' }
      })
    )
  );
  expect(screen.getByRole('alert').textContent).toBe('画面已发生变化，请重试。');
  expect(actionBodies()).toHaveLength(1);
});

it('discards queued input and waits for the submitted action before handing back control', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  const route = fetchMock.getMockImplementation()!;
  let finish!: (value: Response) => void;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) =>
    String(input).endsWith('/action')
      ? new Promise<Response>((resolve) => {
          finish = resolve;
        })
      : route(input, init)
  );
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  const image = await openWorkspaceFrame();
  fireEvent.click(image);
  await waitFor(() => expect(actionBodies()).toHaveLength(1));
  fireEvent.click(image);
  fireEvent.click(screen.getByRole('button', { name: '交还给智能体' }));
  expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/resume'))).toBe(false);
  await act(async () => finish(jsonResponse({ receipt: { execution: 'completed' } })));
  await waitFor(() =>
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/resume'))).toBe(true)
  );
  expect(actionBodies()).toHaveLength(1);
});

it('recovers a timed-out state read without requiring a page reload', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  const route = fetchMock.getMockImplementation()!;
  let timedOut = false;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/state') && !timedOut) {
      timedOut = true;
      return Promise.resolve(jsonResponse({ error: { message: '读取超时，请重试' } }, 408));
    }
    return route(input, init);
  });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  expect(await screen.findByText('画面已暂停，正在重连')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '重新连接' })).toBeNull();
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1), { timeout: 3000 });
  const image = await openWorkspaceFrame();
  expect(image.tabIndex).toBe(0);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('renegotiates a new view ticket after a control fence moves', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  const image = await openWorkspaceFrame();
  await act(async () =>
    FakeWebSocket.instances[0]!.onclose?.({
      code: 4001,
      reason: 'fence moved; renegotiate the view ticket'
    })
  );
  expect(image.tabIndex).toBe(-1);
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
  expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/view'))).toHaveLength(2);
  fireEvent.click(image);
  expect(actionBodies()).toHaveLength(0);
});

it('recovers the existing human lease when the token response was lost', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  const route = fetchMock.getMockImplementation()!;
  let lost = false;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/controller-token') && !lost) {
      lost = true;
      return Promise.resolve(jsonResponse({ error: { message: '暂时不可用' } }, 503));
    }
    return route(input, init);
  });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  const image = await openWorkspaceFrame();
  expect(image.tabIndex).toBe(-1);
  fireEvent.click(screen.getByRole('button', { name: '接管' }));
  await waitFor(() => expect(image.tabIndex).toBe(0));
  expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/takeover'))).toBe(false);
});

it('recovers the same account’s existing takeover if another window acquired it first', async () => {
  const routes: TestRoutes = { transport: 'cdp-screencast', mode: 'agent', waitingOn: 'nothing' };
  installFetchRoutes(routes);
  const original = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/takeover')) {
      routes.mode = 'human';
      routes.waitingOn = 'human_input';
      return Promise.resolve(
        jsonResponse({ error: { code: 'already_human_controlled', message: 'already taken' } }, 409)
      );
    }
    return original(input, init);
  });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  await openWorkspaceFrame();
  fireEvent.click(screen.getByRole('button', { name: '接管' }));
  await screen.findByRole('button', { name: '交还给智能体' });
  expect(screen.queryByRole('alert')).toBeNull();
});

it('names a view negotiation deadline in the UI language instead of the English abort message', async () => {
  vi.useFakeTimers();
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'agent', waitingOn: 'nothing' });
  const route = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) =>
    String(input).endsWith('/view') ? new Promise(() => {}) : route(input, init)
  );
  try {
    render(<InteractionView resourceId="r1" />);
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(15000));
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe('请求超时，请重试。');
    expect(alert.textContent).not.toContain('Request deadline exceeded');
  } finally {
    vi.useRealTimers();
  }
});

it('names a view negotiation refusal in the UI language instead of the English server message', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'agent', waitingOn: 'nothing' });
  const route = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) =>
    String(input).endsWith('/view')
      ? Promise.resolve(
          jsonResponse(
            {
              error: {
                code: 'view_not_negotiable',
                message: 'view negotiation refused: provider_unavailable'
              }
            },
            409
          )
        )
      : route(input, init)
  );
  render(<InteractionView resourceId="r1" />);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('当前无法使用此资源，请稍后重试。');
  expect(alert.textContent).not.toMatch(/view negotiation refused|provider_unavailable/);
});

it('names a takeover refusal in the UI language instead of the English server message', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'agent', waitingOn: 'nothing' });
  const route = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) =>
    String(input).endsWith('/takeover')
      ? Promise.resolve(
          jsonResponse(
            {
              error: {
                code: 'not_controller',
                message: 'no controller lease to hand back'
              }
            },
            409
          )
        )
      : route(input, init)
  );
  render(<InteractionView resourceId="r1" />);
  fireEvent.click(await screen.findByRole('button', { name: '人工接管' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('控制权已改变，请重新接管。');
  expect(alert.textContent).not.toContain('no controller lease to hand back');
});

it('sends the first wheel immediately and combines queued deltas only for the same direction and position', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  const route = fetchMock.getMockImplementation()!;
  let finish!: (response: Response) => void;
  let actions = 0;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/action') && ++actions === 1)
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    return route(input, init);
  });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  const image = await openWorkspaceFrame();
  const wheel = (deltaY: number, clientX = 25, deltaX = 0) =>
    fireEvent.wheel(image, { clientX, clientY: 20, deltaY, deltaX });
  await act(async () => {
    wheel(10);
  });
  expect(actionBodies()).toHaveLength(1);
  wheel(20, 25, 0.5);
  wheel(30, 25, -0.25);
  wheel(-10);
  wheel(-5, 100);
  expect(actionBodies()).toHaveLength(1);
  await act(async () => finish(jsonResponse({ receipt: { execution: 'completed' } })));
  await waitFor(() =>
    expect(actionBodies().map((body) => body.action)).toMatchObject([
      { kind: 'scroll', delta: 10, at: { x: 25 } },
      { kind: 'scroll', axis: 'y', delta: 50, deltaX: 0.25, at: { x: 25 } },
      { kind: 'scroll', delta: -10, at: { x: 25 } },
      { kind: 'scroll', delta: -5, at: { x: 100 } }
    ])
  );
});

it('scales fitted-browser wheel deltas to the guest viewport and preserves page-sized ticks', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  const image = await openWorkspaceFrame();
  vi.mocked(image.getBoundingClientRect).mockReturnValue(new DOMRect(0, 0, 400, 300));
  for (const deltaMode of [0, 1, 2]) {
    await act(async () => {
      fireEvent.wheel(image, { deltaMode, deltaY: 1, clientX: 24, clientY: 30 });
    });
  }
  await waitFor(() =>
    expect(actionBodies().map(({ action }) => action)).toMatchObject([
      { delta: 2, at: { x: 48, y: 60 } },
      { delta: 32 },
      { delta: 600 }
    ])
  );
});

it('sends typing without collecting DOM per key and merges text queued behind a slow request', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  const route = fetchMock.getMockImplementation()!;
  let finish!: (response: Response) => void;
  let actions = 0;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/action') && ++actions === 1)
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    return route(input, init);
  });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  await openWorkspaceFrame();
  const keyboard = screen.getByRole('textbox', { name: '页面键盘输入' });
  fireEvent.change(keyboard, { target: { value: 'a' } });
  await waitFor(() => expect(actionBodies()).toHaveLength(1));
  for (const text of ['b', 'c', '中文']) fireEvent.change(keyboard, { target: { value: text } });
  await act(async () => finish(jsonResponse({ receipt: { execution: 'completed' } })));
  await waitFor(() => expect(actionBodies()).toHaveLength(2));
  expect(actionBodies().map((body) => (body.action as { text: string }).text)).toEqual([
    'a',
    'bc中文'
  ]);
  expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/observe'))).toHaveLength(1);
});

it('preserves text, key and pointer order while coalescing pending typing', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  const route = fetchMock.getMockImplementation()!;
  let finish!: (response: Response) => void;
  let actions = 0;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/action') && ++actions === 1)
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    return route(input, init);
  });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  const image = await openWorkspaceFrame();
  const keyboard = screen.getByRole('textbox', { name: '页面键盘输入' });
  fireEvent.change(keyboard, { target: { value: 'a' } });
  await waitFor(() => expect(actionBodies()).toHaveLength(1));
  fireEvent.change(keyboard, { target: { value: 'b' } });
  fireEvent.keyDown(keyboard, { key: 'Backspace' });
  fireEvent.change(keyboard, { target: { value: 'c' } });
  fireEvent.click(image);
  fireEvent.change(keyboard, { target: { value: 'd' } });
  await act(async () => finish(jsonResponse({ receipt: { execution: 'completed' } })));
  await waitFor(() => expect(actionBodies()).toHaveLength(6));
  expect(actionBodies().map((body) => body.action)).toMatchObject([
    { kind: 'set_text', text: 'a' },
    { kind: 'set_text', text: 'b' },
    { kind: 'key', keys: ['Backspace'] },
    { kind: 'set_text', text: 'c' },
    { kind: 'pointer' },
    { kind: 'set_text', text: 'd' }
  ]);
});

it.each(['none', 'possible'] as const)(
  'refreshes stale typing only when its effect is %s',
  async (effect) => {
    installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
    const route = fetchMock.getMockImplementation()!;
    let actions = 0;
    fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (String(input).endsWith('/action') && ++actions === 1)
        return Promise.resolve(
          jsonResponse({
            receipt: { execution: 'rejected', effect, errorCode: 'observation_stale' }
          })
        );
      return route(input, init);
    });
    render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
    await openWorkspaceFrame();
    fireEvent.change(screen.getByRole('textbox', { name: '页面键盘输入' }), {
      target: { value: '文字' }
    });
    if (effect === 'none') await waitFor(() => expect(actionBodies()).toHaveLength(2));
    else await screen.findByRole('alert');
    expect(actionBodies()).toHaveLength(effect === 'none' ? 2 : 1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/observe'))).toHaveLength(
      effect === 'none' ? 2 : 1
    );
  }
);

it('recovers from an unavailable initial DOM read using the frame visible at click time', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  const original = fetchMock.getMockImplementation()!;
  let reads = 0;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (String(input).includes('/observe?') && ++reads === 1)
      return Promise.resolve(jsonResponse({ error: 'document loading' }, 503));
    return original(input, init);
  });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  const image = await openWorkspaceFrame();
  fireEvent.click(image);
  await waitFor(() => expect(actionBodies()).toHaveLength(1));
  expect(reads).toBe(2);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('accepts a resized frame reusing loaded pixels and waits for different pixels to load', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  const original = fetchMock.getMockImplementation()!;
  let revision = 6;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) =>
    String(input).includes('/observe?')
      ? Promise.resolve(
          jsonResponse({
            observationId: 'obs-' + revision,
            targetRef: 'frame:main',
            revision,
            parts: []
          })
        )
      : original(input, init)
  );
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  const image = await openWorkspaceFrame();
  revision = 7;
  await act(async () => workspaceFrame(2, revision, 'att-1'));
  fireEvent.click(image);
  await waitFor(() => expect(actionBodies()).toHaveLength(1));
  expect(actionBodies()[0]).toMatchObject({
    action: { frameRef: 'frame-2', transformRevision: 7, target: { revision: 7 } }
  });
  revision = 8;
  await act(async () => workspaceFrame(3, revision, 'new-pixels'));
  fireEvent.click(image);
  await screen.findByText('页面位置已更新，请点击当前目标');
  expect(actionBodies()).toHaveLength(1);
  fireEvent.load(image);
  fireEvent.click(image);
  await waitFor(() => expect(actionBodies()).toHaveLength(2));
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each([
  { pixels: 'att-1', shouldReplay: true },
  { pixels: 'changed-layout', shouldReplay: false }
])(
  'recovers a refused click only when the replacement frame has the same pixels ($pixels)',
  async ({ pixels, shouldReplay }) => {
    installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
    const original = fetchMock.getMockImplementation()!;
    let refused = false;
    fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path.endsWith('/action') && !refused) {
        refused = true;
        return Promise.resolve(
          jsonResponse({ refused: { code: 'transform_stale', message: '尺寸已变化' } })
        );
      }
      if (path.endsWith('/observe') && refused)
        return Promise.resolve(
          jsonResponse({ observationId: 'obs-7', targetRef: 'frame:main', revision: 7, parts: [] })
        );
      return original(input, init);
    });
    render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
    const image = await openWorkspaceFrame();
    fireEvent.click(image, { clientX: 160, clientY: 80 });
    await screen.findByText('正在同步网页画面');
    await act(async () => workspaceFrame(2, 7, pixels));
    fireEvent.load(image);
    if (shouldReplay) {
      await waitFor(() => expect(actionBodies()).toHaveLength(2));
      expect(actionBodies()[1]).toMatchObject({
        action: { x: 160, y: 80, transformRevision: 7, frameRef: 'frame-2' }
      });
    } else {
      await screen.findByText('页面位置已更新，请点击当前目标');
      expect(actionBodies()).toHaveLength(1);
    }
    expect(screen.queryByRole('alert')).toBeNull();
  }
);

it('does not replay rejected typing onto a replacement document', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  const original = fetchMock.getMockImplementation()!;
  let rejected = false;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/action')) {
      rejected = true;
      return Promise.resolve(
        jsonResponse({
          receipt: { execution: 'rejected', effect: 'none', errorCode: 'observation_stale' }
        })
      );
    }
    if (rejected && String(input).includes('/observe?'))
      return Promise.resolve(
        jsonResponse({
          observationId: 'next',
          targetRef: 'frame:replacement',
          revision: 7,
          parts: []
        })
      );
    return original(input, init);
  });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  await openWorkspaceFrame();
  fireEvent.change(screen.getByRole('textbox', { name: '页面键盘输入' }), {
    target: { value: '原页面输入' }
  });
  await screen.findByRole('alert');
  expect(actionBodies()).toHaveLength(1);
});

it('sends committed Chinese composition once without sending preedit text', async () => {
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  await openWorkspaceFrame();
  const keyboard = screen.getByRole('textbox', { name: '页面键盘输入' });
  fireEvent.compositionStart(keyboard);
  fireEvent.change(keyboard, { target: { value: 'zhongwen' } });
  expect(actionBodies()).toHaveLength(0);
  fireEvent.compositionEnd(keyboard, { target: { value: '中文' } });
  await waitFor(() => expect(actionBodies()).toHaveLength(1));
  expect(actionBodies()[0]).toMatchObject({ action: { text: '中文' } });
});

it('recovers a restarted tab on selection and retries a failed launch only on request', async () => {
  installFetchRoutes({ transport: 'none', mode: 'agent', waitingOn: 'nothing' });
  const route = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) =>
    String(input).endsWith('/state')
      ? Promise.resolve(
          jsonResponse({
            resourceId: 'r1',
            status: 'unavailable',
            hostRestarted: true,
            controlMode: 'agent',
            waitingOn: 'nothing',
            browserPage: { recovery: 'available', url: 'https://example.test/news' }
          })
        )
      : route(input, init)
  );
  const reopen = vi.fn().mockRejectedValueOnce(Error('网页启动超时')).mockResolvedValue(undefined);
  const tab = (active: boolean) => (
    <InteractionView
      resourceId="r1"
      resourceKind="browser"
      layout="workspace"
      active={active}
      initialAddress="https://example.test/stale"
      onReopen={reopen}
    />
  );
  const view = render(tab(false));
  expect(reopen).not.toHaveBeenCalled();
  view.rerender(tab(true));
  expect(await screen.findByText('未能重新打开网页')).toBeTruthy();
  expect(reopen).toHaveBeenCalledExactlyOnceWith('https://example.test/news', true);
  expect(screen.getByRole('alert').textContent).toContain('网页启动超时');
  view.rerender(tab(false));
  view.rerender(tab(true));
  expect(reopen).toHaveBeenCalledTimes(1);
  expect(
    fetchMock.mock.calls.some(([url]) => /\/(observe|navigation|view)$/.test(String(url)))
  ).toBe(false);
  fireEvent.click(await screen.findByRole('button', { name: '重试打开' }));
  await screen.findByText('正在重新打开网页');
  expect(reopen).toHaveBeenLastCalledWith('https://example.test/news');
  expect(reopen).toHaveBeenCalledTimes(2);
});

it('clears the saved address and never offers reopening on a denied state read', async () => {
  installFetchRoutes({ transport: 'none', mode: 'agent', waitingOn: 'nothing' });
  const route = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) =>
    String(input).endsWith('/state')
      ? Promise.resolve(jsonResponse({ error: { message: 'forbidden' } }, 403))
      : route(input, init)
  );
  const location = vi.fn();
  render(
    <InteractionView
      resourceId="r1"
      resourceKind="browser"
      layout="workspace"
      initialAddress="https://example.test/private"
      onReopen={vi.fn()}
      onLocation={location}
    />
  );
  expect(await screen.findByText('无法访问此网页')).toBeTruthy();
  expect(location).toHaveBeenCalledWith('');
  expect(screen.queryByDisplayValue('https://example.test/private')).toBeNull();
  expect(screen.queryByRole('button', { name: '重新打开网页' })).toBeNull();
});

it('wakes the idle sidebar when media starts in an already open browser', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  installFetchRoutes({ transport: 'none', mode: 'human', waitingOn: 'human_input' });
  const baseRoute = fetchMock.getMockImplementation()!;
  let audio = false;
  let activityReads = 0;
  fetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
    const url = 'https://example.test/';
    const page = { targetRef: 'page:one', title: 'Example', url, media: { audio, video: false } };
    if (String(input).endsWith('/navigation')) return jsonResponse({ ...page, tabs: [page] });
    if (String(input).endsWith('/browser-activity')) {
      activityReads++;
      return jsonResponse({
        resources: audio ? [{ resourceId: 'r1', sessionIds: [], pages: [page] }] : []
      });
    }
    return baseRoute(input, init);
  });
  async function tick(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }
  try {
    render(
      <BrowserActivityProvider enabled getSessionDetail={vi.fn()}>
        <InteractionView resourceId="r1" resourceKind="browser" layout="workspace" active />
      </BrowserActivityProvider>
    );
    await tick(0);
    await tick(750);
    expect(activityReads).toBe(0);
    audio = true;
    await tick(750);
    await tick(1500);
    expect(activityReads).toBe(1);
    audio = false;
    await tick(30_000);
    const idleReads = activityReads;
    await tick(3000);
    expect(activityReads).toBe(idleReads);
    audio = true;
    await tick(750);
    expect(activityReads).toBe(idleReads + 1);
  } finally {
    vi.useRealTimers();
  }
});

it('deduplicates state polling during replacement recovery and pauses state/pageInfo polling while hidden', async () => {
  vi.useFakeTimers();
  installFetchRoutes({ transport: 'none', mode: 'agent', waitingOn: 'nothing' });
  const baseRoute = fetchMock.getMockImplementation()!;
  let stateCalls = 0;
  let navigationCalls = 0;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname.endsWith('/state')) {
      stateCalls++;
      return Promise.resolve(
        jsonResponse({
          resourceId: 'r1',
          status: 'active',
          controlMode: 'agent',
          controller: null,
          waitingOn: 'nothing',
          fence: 3,
          revision: 4,
          eventCursor: 'e1',
          lastFrameAt: null,
          browserPage: { recovery: 'opening', url: 'https://example.test/reopening' }
        })
      );
    }
    if (url.pathname.endsWith('/navigation') && (!init?.method || init.method === 'GET')) {
      navigationCalls++;
    }
    return baseRoute(input, init);
  });

  try {
    render(<InteractionView resourceId="r1" resourceKind="browser" layout="workspace" active />);
    await act(async () => {});
    await act(async () => {});
    const initialStates = stateCalls;
    const initialNavs = navigationCalls;
    expect(initialStates).toBe(1);
    expect(initialNavs).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(stateCalls - initialStates).toBe(1);
    expect(navigationCalls - initialNavs).toBe(2);

    const hiddenStates = stateCalls;
    const hiddenNavs = navigationCalls;
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(stateCalls).toBe(hiddenStates);
    expect(navigationCalls).toBe(hiddenNavs);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => {});
    expect(stateCalls).toBe(hiddenStates + 1);
    expect(navigationCalls).toBe(hiddenNavs + 1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    expect(navigationCalls).toBe(hiddenNavs + 2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    expect(stateCalls).toBe(hiddenStates + 2);
  } finally {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  }
});

it('keeps 60s controllerToken renewal active while hidden so >5m human leases stay alive', async () => {
  vi.useFakeTimers();
  installFetchRoutes({ transport: 'none', mode: 'human', waitingOn: 'human_input' });
  const baseRoute = fetchMock.getMockImplementation()!;
  let tokenCalls = 0;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname.endsWith('/controller-token')) tokenCalls++;
    return baseRoute(input, init);
  });

  try {
    render(<InteractionView resourceId="r1" active />);
    await act(async () => {});
    await act(async () => {});
    expect(tokenCalls).toBe(1);
    expect(screen.getByRole('button', { name: '交还代理' })).toBeTruthy();

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(360_000);
    });

    expect(tokenCalls).toBe(7);
    expect(screen.queryByText(/控制权已失效/)).toBeNull();
    expect(screen.getByRole('button', { name: '交还代理' })).toBeTruthy();
  } finally {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  }
});

it('ignores a stale pre-takeover /state response that settles after takeover finishes', async () => {
  vi.useFakeTimers();
  const routes = {
    transport: 'none',
    mode: 'agent' as 'agent' | 'human',
    waitingOn: 'agent_step' as TestRoutes['waitingOn']
  };
  installFetchRoutes(routes);
  const baseRoute = fetchMock.getMockImplementation()!;
  let stateCalls = 0;
  let resolveStalePoll: ((response: Response) => void) | undefined;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname.endsWith('/state')) {
      stateCalls++;
      if (stateCalls === 2) {
        return new Promise((resolve) => {
          resolveStalePoll = resolve;
        });
      }
      return Promise.resolve(
        jsonResponse({
          resourceId: 'r1',
          status: 'active',
          controlMode: routes.mode,
          controller: null,
          waitingOn: routes.waitingOn,
          fence: 3,
          revision: 4,
          eventCursor: 'e1',
          lastFrameAt: null
        })
      );
    }
    return baseRoute(input, init);
  });

  try {
    render(<InteractionView resourceId="r1" resourceKind="browser" layout="workspace" active />);
    await act(async () => {});
    await act(async () => {});
    expect(screen.getByRole('button', { name: '接管' })).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(stateCalls).toBe(2);

    routes.mode = 'human';
    routes.waitingOn = 'human_input';
    fireEvent.click(screen.getByRole('button', { name: '接管' }));
    await act(async () => {});
    await act(async () => {});
    expect(screen.getByRole('button', { name: '交还给智能体' })).toBeTruthy();

    resolveStalePoll?.(
      jsonResponse({
        resourceId: 'r1',
        status: 'active',
        controlMode: 'agent',
        controller: null,
        waitingOn: 'agent_step',
        fence: 3,
        revision: 4,
        eventCursor: 'e1',
        lastFrameAt: null
      })
    );
    await act(async () => {});
    await act(async () => {});

    expect(screen.getByRole('button', { name: '交还给智能体' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '接管' })).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('coalesces concurrent /state probes and runs an immediate refresh after returning visible mid-flight', async () => {
  vi.useFakeTimers();
  installFetchRoutes({ transport: 'none', mode: 'agent', waitingOn: 'nothing' });
  const baseRoute = fetchMock.getMockImplementation()!;
  let stateCalls = 0;
  let navCalls = 0;
  let resolveDeferredState: ((response: Response) => void) | undefined;
  let failNextNav = false;
  let deferNextState = false;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname.endsWith('/state')) {
      stateCalls++;
      if (deferNextState) {
        deferNextState = false;
        return new Promise((resolve) => {
          resolveDeferredState = resolve;
        });
      }
      return Promise.resolve(
        jsonResponse({
          resourceId: 'r1',
          status: 'active',
          controlMode: 'agent',
          controller: null,
          waitingOn: 'nothing',
          fence: 3,
          revision: 4,
          eventCursor: 'e1',
          lastFrameAt: null
        })
      );
    }
    if (url.pathname.endsWith('/navigation') && (!init?.method || init.method === 'GET')) {
      navCalls++;
      if (failNextNav) {
        failNextNav = false;
        return Promise.resolve(jsonResponse({ error: 'lost' }, 404));
      }
    }
    return baseRoute(input, init);
  });

  try {
    render(<InteractionView resourceId="r1" resourceKind="browser" layout="workspace" active />);
    await act(async () => {});
    await act(async () => {});
    expect(stateCalls).toBe(1);
    expect(navCalls).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    expect(navCalls).toBe(2);

    deferNextState = true;
    failNextNav = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    expect(navCalls).toBe(3);
    expect(stateCalls).toBe(2);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    expect(stateCalls).toBe(2);
    expect(navCalls).toBe(3);

    resolveDeferredState?.(
      jsonResponse({
        resourceId: 'r1',
        status: 'active',
        controlMode: 'agent',
        controller: null,
        waitingOn: 'nothing',
        fence: 3,
        revision: 4,
        eventCursor: 'e1',
        lastFrameAt: null
      })
    );
    await act(async () => {});
    await act(async () => {});

    expect(stateCalls).toBe(3);
    expect(navCalls).toBe(4);
  } finally {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  }
});

it('retains control after the renewal deadline and renews again after 60s', async () => {
  vi.useFakeTimers();
  installFetchRoutes({ transport: 'none', mode: 'human', waitingOn: 'human_input' });
  const route = fetchMock.getMockImplementation()!;
  let tokenCalls = 0;
  let renewalSignal: AbortSignal | null | undefined;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/controller-token') && ++tokenCalls === 2) {
      renewalSignal = init?.signal;
      return new Promise(() => {});
    }
    return route(input, init);
  });
  try {
    render(<InteractionView resourceId="r1" />);
    await act(async () => {});
    expect(tokenCalls).toBe(1);
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => vi.advanceTimersByTimeAsync(75_000));
    expect(renewalSignal?.reason).toBeInstanceOf(DOMException);
    expect(renewalSignal?.reason.name).toBe('TimeoutError');
    expect(screen.getByRole('button', { name: '交还代理' })).toBeTruthy();
    expect(screen.queryByText(/控制权已失效/)).toBeNull();

    await act(async () => vi.advanceTimersByTimeAsync(59_999));
    expect(tokenCalls).toBe(2);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(tokenCalls).toBe(3);
  } finally {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  }
});

it('waits for an in-flight renewal before requesting a controller token on reconnect', async () => {
  vi.useFakeTimers();
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  const route = fetchMock.getMockImplementation()!;
  let tokenCalls = 0;
  let finishRenewal!: (response: Response) => void;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/controller-token') && ++tokenCalls === 2)
      return new Promise((resolve) => {
        finishRenewal = resolve;
      });
    return route(input, init);
  });
  try {
    render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
    await act(async () => {});
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.serverOpen();
      socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(tokenCalls).toBe(2);
    await act(async () => {
      socket.onclose?.({ code: 4001, reason: 'fence moved; renegotiate the view ticket' });
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(tokenCalls).toBe(2);

    await act(async () => finishRenewal(jsonResponse({ error: 'old fence' }, 409)));
    expect(tokenCalls).toBe(3);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(screen.queryByText(/控制权已失效/)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['takeover', 'resume'] as const)(
  'reconciles control after reconnect interrupts %s',
  async (transfer) => {
    vi.useFakeTimers();
    const takingOver = transfer === 'takeover';
    const routes: TestRoutes = {
      transport: 'cdp-screencast',
      mode: takingOver ? 'agent' : 'human',
      waitingOn: takingOver ? 'agent_step' : 'human_input'
    };
    const calls = installFetchRoutes(routes);
    const route = fetchMock.getMockImplementation()!;
    let finishTransfer!: (response: Response) => void;
    let finishReconciliation: (() => void) | undefined;
    const stateReads = () => calls.filter((call) => call.endsWith('/state')).length;
    fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (String(input).endsWith(`/${transfer}`))
        return new Promise((resolve) => {
          finishTransfer = resolve;
        });
      const response = route(input, init);
      if (String(input).endsWith('/state') && stateReads() === 3)
        return new Promise((resolve) => {
          finishReconciliation = () => resolve(response);
        });
      return response;
    });
    const tokenReads = () => calls.filter((call) => call.endsWith('/controller-token')).length;
    try {
      render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
      await act(async () => {});
      const socket = FakeWebSocket.instances[0]!;
      await act(async () => {
        socket.serverOpen();
        socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
      });

      await act(async () =>
        fireEvent.click(screen.getByRole('button', { name: takingOver ? '接管' : '交还给智能体' }))
      );
      expect(finishTransfer).toBeDefined();
      routes.mode = 'human';
      routes.waitingOn = 'human_input';
      await act(async () => {
        socket.onclose?.({ code: 4001, reason: 'fence moved; renegotiate the view ticket' });
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(stateReads()).toBe(2);
      expect(tokenReads()).toBe(takingOver ? 0 : 1);

      await act(async () => vi.advanceTimersByTimeAsync(1500));
      expect(stateReads()).toBe(2);

      if (!takingOver) {
        routes.mode = 'agent';
        routes.waitingOn = 'agent_step';
      }
      await act(async () =>
        finishTransfer(
          jsonResponse(
            takingOver
              ? { controlMode: 'human', nodeConfirmed: true, inFlightUnknown: [] }
              : { controlMode: 'agent', fence: 5 }
          )
        )
      );
      expect(finishReconciliation).toBeDefined();
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      expect(stateReads()).toBe(3);
      await act(async () => finishReconciliation?.());
      expect(tokenReads()).toBe(1);
      expect(
        screen.getByRole('button', { name: takingOver ? '交还给智能体' : '接管' })
      ).toBeTruthy();
      if (!takingOver) expect(screen.getByText('智能体操作中')).toBeTruthy();
      expect(stateReads()).toBe(3);
      expect(FakeWebSocket.instances).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  }
);

it('opens the replacement read-only lane while workflow handback is still pending', async () => {
  vi.useFakeTimers();
  const routes: TestRoutes = {
    transport: 'cdp-screencast',
    mode: 'human',
    waitingOn: 'human_input'
  };
  const calls = installFetchRoutes(routes);
  const route = fetchMock.getMockImplementation()!;
  let finishTransfer!: (response: Response) => void;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (new URL(String(input), 'http://localhost').pathname.endsWith('/resume')) {
      calls.push('POST /api/v1/interactions/r1/resume');
      return new Promise((resolve) => {
        finishTransfer = resolve;
      });
    }
    return route(input, init);
  });
  let finishHandback!: () => void;
  const handback = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finishHandback = resolve;
      })
  );
  const continuation = { sessionId: 's1', installationId: 'i1', controlVersion: 2 };
  try {
    render(
      <InteractionView
        resourceId="r1"
        layout="workspace"
        resourceKind="browser"
        onWorkflowHandback={handback}
      />
    );
    await act(async () => {});
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.serverOpen();
      socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
    });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '交还给智能体' })));
    await act(async () => {
      socket.onclose?.({ code: 4001, reason: 'fence moved; renegotiate the view ticket' });
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(FakeWebSocket.instances).toHaveLength(1);

    routes.mode = 'agent';
    routes.waitingOn = 'agent_step';
    await act(async () =>
      finishTransfer(jsonResponse({ controlMode: 'agent', fence: 5, continuation }))
    );
    expect(handback).toHaveBeenCalledWith(continuation);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const replacement = FakeWebSocket.instances[1]!;
    await act(async () => {
      replacement.serverOpen();
      replacement.receive({
        wireVersion: 1,
        lane: 'watch_result',
        resourceId: 'r1',
        admitted: true
      });
    });
    expect(replacement.sent.map((message) => JSON.parse(message))).toEqual([
      expect.objectContaining({ lane: 'watch', ticketRef: 'ticket-1' })
    ]);
    expect(calls.filter((call) => call.endsWith('/controller-token'))).toHaveLength(1);
    expect(screen.queryByRole('button', { name: '交还给智能体' })).toBeNull();
  } finally {
    await act(async () => finishHandback?.());
    vi.useRealTimers();
  }
});

it('discards a bootstrap token that settles after the state poll reports loss of control', async () => {
  vi.useFakeTimers();
  const routes: TestRoutes = { transport: 'none', mode: 'human', waitingOn: 'human_input' };
  installFetchRoutes(routes);
  const route = fetchMock.getMockImplementation()!;
  let finishToken!: (response: Response) => void;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/controller-token'))
      return new Promise((resolve) => {
        finishToken = resolve;
      });
    if (String(input).endsWith('/state') && routes.mode === 'agent')
      return Promise.resolve(
        jsonResponse({ resourceId: 'r1', controlMode: 'agent', waitingOn: 'agent_step', fence: 4 })
      );
    return route(input, init);
  });
  try {
    render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
    await act(async () => {});
    expect(finishToken).toBeDefined();

    routes.mode = 'agent';
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(screen.getByText('智能体操作中')).toBeTruthy();

    await act(async () => finishToken(jsonResponse({ controllerToken: 'late-token' })));
    expect(screen.getByRole('button', { name: '接管' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '交还给智能体' })).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('drops the controller token when control returns to the agent during page replacement', async () => {
  vi.useFakeTimers();
  installFetchRoutes({ transport: 'none', mode: 'human', waitingOn: 'human_input' });
  const route = fetchMock.getMockImplementation()!;
  let stateCalls = 0;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (!String(input).endsWith('/state')) return route(input, init);
    const human = ++stateCalls === 1;
    return Promise.resolve(
      jsonResponse({
        resourceId: 'r1',
        status: 'active',
        controlMode: human ? 'human' : 'agent',
        waitingOn: human ? 'human_input' : 'agent_step',
        fence: human ? 3 : 4,
        browserPage: { recovery: 'opening' }
      })
    );
  });
  try {
    render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
    await act(async () => {});
    expect(screen.getByRole('button', { name: '交还给智能体' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '接管' })).toBeNull();

    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(stateCalls).toBe(2);
    expect(screen.getByText('智能体操作中')).toBeTruthy();
    expect(screen.getByRole('button', { name: '接管' })).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it('does not probe state when a pending pageInfo request fails while hidden', async () => {
  vi.useFakeTimers();
  const calls = installFetchRoutes({ transport: 'none', mode: 'agent', waitingOn: 'agent_step' });
  const route = fetchMock.getMockImplementation()!;
  let finishNavigation: ((response: Response) => void) | undefined;
  let navCalls = 0;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/navigation') && ++navCalls === 2)
      return new Promise((resolve) => {
        finishNavigation = resolve;
      });
    return route(input, init);
  });
  const stateReads = () => calls.filter((call) => call.endsWith('/state')).length;
  try {
    render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(750));
    expect(finishNavigation).toBeDefined();
    expect(stateReads()).toBe(1);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => finishNavigation?.(jsonResponse({ error: 'denied' }, 403)));
    expect(stateReads()).toBe(1);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => fireEvent(document, new Event('visibilitychange')));
    expect(stateReads()).toBe(2);
    expect(navCalls).toBe(3);
  } finally {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  }
});

it('aborts pageInfo recovery backoff on hide and reads again only on visibility return', async () => {
  vi.useFakeTimers();
  installFetchRoutes({ transport: 'none', mode: 'agent', waitingOn: 'agent_step' });
  const route = fetchMock.getMockImplementation()!;
  const navigationSignals: (AbortSignal | null | undefined)[] = [];
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/navigation')) {
      navigationSignals.push(init?.signal);
      if (navigationSignals.length === 2)
        return Promise.resolve(jsonResponse({ error: 'restarting' }, 502));
    }
    return route(input, init);
  });
  try {
    render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(750));
    expect(navigationSignals).toHaveLength(2);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    expect(navigationSignals[1]?.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(navigationSignals).toHaveLength(2);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => fireEvent(document, new Event('visibilitychange')));
    expect(navigationSignals).toHaveLength(3);
    expect(navigationSignals[2]?.aborted).toBe(false);
  } finally {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  }
});

it('waits for visibility before probing state on bootstrap and removes the wait on unmount', async () => {
  const calls = installFetchRoutes({ transport: 'none', mode: 'agent', waitingOn: 'agent_step' });
  const stateReads = () => calls.filter((call) => call.endsWith('/state')).length;
  const changeVisibility = (value: DocumentVisibilityState) => {
    Object.defineProperty(document, 'visibilityState', { value, configurable: true });
    fireEvent(document, new Event('visibilitychange'));
  };
  try {
    changeVisibility('hidden');
    const paused = render(
      <InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />
    );
    await act(async () => {});
    expect(stateReads()).toBe(0);
    paused.unmount();

    render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
    await act(async () => changeVisibility('visible'));
    expect(stateReads()).toBe(1);
    expect(calls.filter((call) => call.endsWith('/view'))).toHaveLength(1);
  } finally {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  }
});

it.each([
  { status: 200, page: { status: 'closed' } },
  { status: 200, page: { status: 'active' } },
  { status: 403, page: { error: 'denied' } }
])(
  'ignores a stale pageInfo recovery response ($status, $page) after takeover',
  async ({ status, page }) => {
    vi.useFakeTimers();
    const routes: TestRoutes = { transport: 'none', mode: 'agent', waitingOn: 'agent_step' };
    installFetchRoutes(routes);
    const route = fetchMock.getMockImplementation()!;
    let failNavigation = false;
    let deferState = false;
    let finishRecovery: ((response: Response) => void) | undefined;
    const onLocation = vi.fn();
    fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (String(input).endsWith('/navigation') && failNavigation) {
        failNavigation = false;
        return Promise.resolve(jsonResponse({ error: 'denied' }, 403));
      }
      if (String(input).endsWith('/state') && deferState) {
        deferState = false;
        return new Promise((resolve) => {
          finishRecovery = resolve;
        });
      }
      return route(input, init);
    });
    try {
      render(
        <InteractionView
          resourceId="r1"
          resourceKind="browser"
          layout="workspace"
          onLocation={onLocation}
        />
      );
      await act(async () => {});
      failNavigation = true;
      deferState = true;
      await act(async () => vi.advanceTimersByTimeAsync(750));
      expect(finishRecovery).toBeDefined();

      routes.mode = 'human';
      routes.waitingOn = 'human_input';
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '接管' })));
      expect(screen.getByRole('button', { name: '交还给智能体' })).toBeTruthy();

      await act(async () =>
        finishRecovery?.(
          jsonResponse(
            {
              resourceId: 'r1',
              controlMode: 'agent',
              waitingOn: 'agent_step',
              fence: 3,
              ...page
            },
            status
          )
        )
      );
      expect(screen.getByRole('button', { name: '交还给智能体' })).toBeTruthy();
      expect(onLocation).not.toHaveBeenCalledWith('');
    } finally {
      vi.useRealTimers();
    }
  }
);

it('does not apply an opening-recovery poll older than the known fence', async () => {
  vi.useFakeTimers();
  installFetchRoutes({ transport: 'none', mode: 'agent', waitingOn: 'nothing' });
  const route = fetchMock.getMockImplementation()!;
  let stateCalls = 0;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (!String(input).endsWith('/state')) return route(input, init);
    return Promise.resolve(
      jsonResponse({
        resourceId: 'r1',
        controlMode: 'agent',
        waitingOn: 'nothing',
        status: 'closed',
        ...(++stateCalls === 1 ? { fence: 5, browserPage: { recovery: 'opening' } } : { fence: 4 })
      })
    );
  });
  try {
    render(<InteractionView resourceId="r1" resourceKind="browser" layout="workspace" />);
    await act(async () => {});
    expect(screen.getByText('正在重新打开网页')).toBeTruthy();

    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(stateCalls).toBe(2);
    expect(screen.getByText('正在重新打开网页')).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['bootstrap', 'pageInfo fallback', 'bootstrap hidden again'])(
  'reads fresh state after visibility return during a pending %s probe',
  async (source) => {
    vi.useFakeTimers();
    const bootstrapping = source !== 'pageInfo fallback';
    installFetchRoutes({ transport: 'none', mode: 'agent', waitingOn: 'nothing' });
    const route = fetchMock.getMockImplementation()!;
    let stateCalls = 0;
    let navCalls = 0;
    let finishOldProbe: ((response: Response) => void) | undefined;
    const onLocation = vi.fn();
    fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (String(input).endsWith('/state') && ++stateCalls === (bootstrapping ? 1 : 2))
        return new Promise((resolve) => {
          finishOldProbe = resolve;
        });
      if (
        String(input).endsWith('/navigation') &&
        ++navCalls === 2 &&
        source === 'pageInfo fallback'
      )
        return Promise.resolve(jsonResponse({ error: 'denied' }, 403));
      return route(input, init);
    });
    try {
      render(
        <InteractionView
          resourceId="r1"
          resourceKind="browser"
          layout="workspace"
          onLocation={onLocation}
        />
      );
      await act(async () => {});
      if (!bootstrapping) await act(async () => vi.advanceTimersByTimeAsync(750));
      expect(finishOldProbe).toBeDefined();

      const beforeVisible = stateCalls;
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      fireEvent(document, new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      fireEvent(document, new Event('visibilitychange'));
      await act(async () => {});
      if (!bootstrapping) expect(stateCalls).toBe(beforeVisible + 1);
      if (source === 'bootstrap hidden again') {
        expect(stateCalls).toBe(beforeVisible + 1);
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        fireEvent(document, new Event('visibilitychange'));
      }
      await act(async () => finishOldProbe?.(jsonResponse({ error: 'old denial' }, 403)));
      if (source === 'bootstrap hidden again') {
        expect(stateCalls).toBe(beforeVisible + 1);
        Object.defineProperty(document, 'visibilityState', {
          value: 'visible',
          configurable: true
        });
        await act(async () => fireEvent(document, new Event('visibilitychange')));
      }
      expect(stateCalls).toBe(
        source === 'bootstrap hidden again' ? beforeVisible + 2 : beforeVisible + 1
      );
      expect(onLocation).toHaveBeenLastCalledWith('https://example.test/');
    } finally {
      vi.useRealTimers();
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    }
  }
);

it('keeps 60s human lease renewal active across a hidden WebSocket reconnect', async () => {
  vi.useFakeTimers();
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'human_input' });
  const route = fetchMock.getMockImplementation()!;
  let tokenCalls = 0;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/controller-token')) tokenCalls++;
    return route(input, init);
  });
  try {
    render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" active />);
    await act(async () => {});
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.serverOpen();
      socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
    });
    expect(tokenCalls).toBe(1);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => {
      socket.onclose?.({ code: 1006, reason: 'network drop' });
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(FakeWebSocket.instances).toHaveLength(1);

    await act(async () => vi.advanceTimersByTimeAsync(360_000));
    expect(tokenCalls).toBe(7);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => fireEvent(document, new Event('visibilitychange')));
    await act(async () => {});
    expect(tokenCalls).toBe(8);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(screen.getByRole('button', { name: '交还给智能体' })).toBeTruthy();
  } finally {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  }
});

it('aborts the shared /state probe on hide so 502 backoff does not continue while hidden', async () => {
  vi.useFakeTimers();
  installFetchRoutes({ transport: 'none', mode: 'agent', waitingOn: 'agent_step' });
  const route = fetchMock.getMockImplementation()!;
  const stateSignals: (AbortSignal | null | undefined)[] = [];
  let failState502 = true;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/state')) {
      stateSignals.push(init?.signal);
      if (failState502) {
        failState502 = false;
        return Promise.resolve(jsonResponse({ error: 'restarting' }, 502));
      }
    }
    return route(input, init);
  });
  try {
    render(<InteractionView resourceId="r1" resourceKind="browser" layout="workspace" active />);
    await act(async () => {});
    expect(stateSignals).toHaveLength(1);
    expect(stateSignals[0]?.aborted).toBe(false);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    expect(stateSignals[0]?.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(stateSignals).toHaveLength(1);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => fireEvent(document, new Event('visibilitychange')));
    await act(async () => {});
    expect(stateSignals).toHaveLength(2);
    expect(stateSignals[1]?.aborted).toBe(false);
    expect(screen.getByRole('button', { name: '接管' })).toBeTruthy();
  } finally {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  }
});

it('reopens the read-only watch lane during /resume once /state reports the agent fence', async () => {
  vi.useFakeTimers();
  const routes: TestRoutes = {
    transport: 'cdp-screencast',
    mode: 'human',
    waitingOn: 'human_input'
  };
  installFetchRoutes(routes);
  const route = fetchMock.getMockImplementation()!;
  let finishResume!: (response: Response) => void;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    if (new URL(String(input), 'http://localhost').pathname.endsWith('/resume')) {
      return new Promise((resolve) => {
        finishResume = resolve;
      });
    }
    return route(input, init);
  });
  try {
    render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
    await act(async () => {});
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.serverOpen();
      socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
    });

    await act(async () => fireEvent.click(screen.getByRole('button', { name: '交还给智能体' })));
    routes.mode = 'agent';
    routes.waitingOn = 'agent_step';
    await act(async () => {
      socket.onclose?.({ code: 4001, reason: 'fence moved; renegotiate the view ticket' });
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(screen.queryByRole('button', { name: '交还给智能体' })).toBeNull();
    await act(async () => finishResume(jsonResponse({ controlMode: 'agent', fence: 5 })));
    expect(screen.getByRole('button', { name: '接管' })).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps acquiring controller token and 60s keepalive when hidden takeover triggers WS reconnect', async () => {
  vi.useFakeTimers();
  const routes: TestRoutes = {
    transport: 'cdp-screencast',
    mode: 'agent',
    waitingOn: 'agent_step'
  };
  installFetchRoutes(routes);
  const route = fetchMock.getMockImplementation()!;
  let finishTakeover!: (response: Response) => void;
  let tokenCalls = 0;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    const pathname = new URL(String(input), 'http://localhost').pathname;
    if (pathname.endsWith('/takeover')) {
      return new Promise((resolve) => {
        finishTakeover = resolve;
      });
    }
    if (pathname.endsWith('/controller-token')) tokenCalls++;
    return route(input, init);
  });
  try {
    render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" active />);
    await act(async () => {});
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.serverOpen();
      socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
    });

    fireEvent.click(screen.getByRole('button', { name: '接管' }));
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => {
      socket.onclose?.({ code: 4001, reason: 'fence moved; renegotiate the view ticket' });
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(FakeWebSocket.instances).toHaveLength(1);

    routes.mode = 'human';
    routes.waitingOn = 'human_input';
    await act(async () => {
      finishTakeover(
        jsonResponse({ controlMode: 'human', nodeConfirmed: true, inFlightUnknown: [] })
      );
    });
    expect(tokenCalls).toBe(1);

    await act(async () => vi.advanceTimersByTimeAsync(180_000));
    expect(tokenCalls).toBe(4);
  } finally {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  }
});

it('aborts a stalled /resume request on its 15s deadline and unblocks watch lane reconnect', async () => {
  vi.useFakeTimers();
  const routes: TestRoutes = {
    transport: 'cdp-screencast',
    mode: 'human',
    waitingOn: 'human_input'
  };
  installFetchRoutes(routes);
  const route = fetchMock.getMockImplementation()!;
  let resumeSignal: AbortSignal | null | undefined;
  let viewCalls = 0;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    const pathname = new URL(String(input), 'http://localhost').pathname;
    if (pathname.endsWith('/view')) viewCalls++;
    if (pathname.endsWith('/resume')) {
      resumeSignal = init?.signal;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted.', 'AbortError')),
          { once: true }
        );
      });
    }
    return route(input, init);
  });
  try {
    render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" active />);
    await act(async () => {});
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.serverOpen();
      socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
    });
    expect(viewCalls).toBe(1);

    await act(async () => fireEvent.click(screen.getByRole('button', { name: '交还给智能体' })));
    await act(async () => {
      socket.onclose?.({ code: 1006, reason: 'network drop' });
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(resumeSignal?.aborted).toBe(false);
    expect(viewCalls).toBe(1);

    routes.mode = 'agent';
    routes.waitingOn = 'agent_step';
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(resumeSignal?.aborted).toBe(true);
    expect(viewCalls).toBe(2);
    expect(FakeWebSocket.instances).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it('ignores hidden AbortError from post-handback refreshState', async () => {
  vi.useFakeTimers();
  const routes: TestRoutes = {
    transport: 'cdp-screencast',
    mode: 'human',
    waitingOn: 'human_input',
    continuation: { sessionId: 's1', installationId: 'inst-1', controlVersion: 1 }
  };
  installFetchRoutes(routes);
  const route = fetchMock.getMockImplementation()!;
  let abortStateNext = false;
  let abortStateStarted = false;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/state') && abortStateNext) {
      abortStateNext = false;
      abortStateStarted = true;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted.', 'AbortError'))
        );
      });
    }
    return route(input, init);
  });

  let resolveHandback!: () => void;
  const handbackPromise = new Promise<void>((resolve) => {
    resolveHandback = resolve;
  });
  const onWorkflowHandback = vi.fn(() => handbackPromise);
  try {
    render(
      <InteractionView
        resourceId="r1"
        resourceKind="browser"
        layout="workspace"
        active
        onWorkflowHandback={onWorkflowHandback}
      />
    );
    await act(async () => {});

    routes.mode = 'agent';
    routes.waitingOn = 'agent_step';
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '交还给智能体' }));
      await Promise.resolve();
    });
    expect(onWorkflowHandback).toHaveBeenCalledTimes(1);

    abortStateNext = true;
    await act(async () => {
      resolveHandback();
      for (let i = 0; i < 10 && !abortStateStarted; i++) await Promise.resolve();
    });
    expect(abortStateStarted).toBe(true);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    await act(async () => {
      fireEvent(document, new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/aborted/i)).toBeNull();

    // Deferred post-handback refresh replays once visibility returns.
    abortStateNext = false;
    abortStateStarted = false;
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => {
      fireEvent(document, new Event('visibilitychange'));
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(screen.queryByRole('alert')).toBeNull();
  } finally {
    resolveHandback();
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  }
});

it('defers post-handback state and observation probes when view hides before workflow callback settles', async () => {
  vi.useFakeTimers();
  const routes: TestRoutes = {
    transport: 'cdp-screencast',
    mode: 'human',
    waitingOn: 'human_input',
    continuation: { sessionId: 's1', installationId: 'inst-1', controlVersion: 1 }
  };
  installFetchRoutes(routes);
  const route = fetchMock.getMockImplementation()!;
  let stateCallsAfterHide = 0;
  let observeCallsAfterHide = 0;
  let counting = false;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (counting && url.endsWith('/state')) stateCallsAfterHide += 1;
    if (counting && url.includes('/observe')) observeCallsAfterHide += 1;
    return route(input, init);
  });

  let resolveHandback!: () => void;
  const handbackPromise = new Promise<void>((resolve) => {
    resolveHandback = resolve;
  });
  let handbackStarted = false;
  try {
    render(
      <InteractionView
        resourceId="r1"
        resourceKind="computer"
        layout="workspace"
        active
        onWorkflowHandback={() => {
          handbackStarted = true;
          return handbackPromise;
        }}
      />
    );
    await act(async () => {});

    routes.mode = 'agent';
    routes.waitingOn = 'agent_step';
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(screen.getByText('结束接管'));
      for (let i = 0; i < 10 && !handbackStarted; i++) await Promise.resolve();
    });
    expect(handbackStarted).toBe(true);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    await act(async () => {
      fireEvent(document, new Event('visibilitychange'));
      await Promise.resolve();
    });
    counting = true;
    await act(async () => {
      resolveHandback();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(stateCallsAfterHide).toBe(0);
    expect(observeCallsAfterHide).toBe(0);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => {
      fireEvent(document, new Event('visibilitychange'));
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(stateCallsAfterHide).toBeGreaterThanOrEqual(1);
    expect(observeCallsAfterHide).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole('alert')).toBeNull();
  } finally {
    resolveHandback();
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  }
});

it('checks /navigation access and transitions to closed while slow workflow handback awaits', async () => {
  vi.useFakeTimers();
  const routes: TestRoutes = {
    transport: 'cdp-screencast',
    mode: 'human',
    waitingOn: 'human_input',
    continuation: { sessionId: 's1', installationId: 'inst-1', controlVersion: 1 }
  };
  installFetchRoutes(routes);
  const route = fetchMock.getMockImplementation()!;
  let returnPage404 = false;
  fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/navigation') && returnPage404) {
      return Promise.resolve(jsonResponse({ error: 'closed', code: 'page_closed' }, 404));
    }
    if (url.endsWith('/state') && returnPage404) {
      return Promise.resolve(
        jsonResponse({
          resourceId: 'r1',
          controlMode: 'agent',
          controller: null,
          waitingOn: 'agent_step',
          fence: 5,
          revision: 5,
          eventCursor: '1',
          lastFrameAt: null,
          status: 'closed'
        })
      );
    }
    return route(input, init);
  });

  let resolveHandback!: () => void;
  const handbackPromise = new Promise<void>((resolve) => {
    resolveHandback = resolve;
  });
  const onWorkflowHandback = vi.fn(() => handbackPromise);
  try {
    render(
      <InteractionView
        resourceId="r1"
        resourceKind="browser"
        layout="workspace"
        active
        onWorkflowHandback={onWorkflowHandback}
      />
    );
    await act(async () => {});

    routes.mode = 'agent';
    routes.waitingOn = 'agent_step';
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '交还给智能体' }));
      await Promise.resolve();
    });
    expect(onWorkflowHandback).toHaveBeenCalledTimes(1);

    returnPage404 = true;
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(screen.getByText('网页已关闭')).toBeTruthy();
  } finally {
    resolveHandback();
    vi.useRealTimers();
  }
});

it('desktop browsers do not request or render streamed frames even if the webview is unavailable', async () => {
  vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
  installFetchRoutes({ transport: 'cdp-screencast', mode: 'human', waitingOn: 'nothing' });
  render(<InteractionView resourceId="r1" layout="workspace" resourceKind="browser" />);
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  const socket = FakeWebSocket.instances[0]!;
  act(() => socket.serverOpen());
  expect(JSON.parse(socket.sent[0]!)).toMatchObject({ lane: 'watch', frames: false });
  act(() => socket.receive({ wireVersion: 1, lane: 'watch_result', admitted: true }));
  await screen.findByText('桌面浏览器未就绪，请重启 KeeCo 开发版。');
  act(() =>
    socket.receive({
      wireVersion: 1,
      lane: 'view',
      dataRef: 'unexpected-frame',
      frameId: 1,
      revision: 0,
      mimeType: 'image/jpeg',
      byteSize: 1,
      capturedAt: new Date().toISOString()
    })
  );
  expect(document.querySelector('.sess-ix-frame-img, .browser-motion-canvas')).toBeNull();
});
