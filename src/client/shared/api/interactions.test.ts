import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  InteractionLaneClient,
  InteractionLaneCloseError,
  INTERACTION_VIEW_PROTOCOL,
  interactionFrameUrl,
  interactionLaneAccessLost,
  interactionLaneCloseReasonText,
  interactionsApi
} from './interactions';

/**
 * WP06 客户端交互通道：HTTP 命令的路径/方法/请求体，与三 lane 客户端在
 * 假 WebSocket 上的线行为（watch 入场、帧+ack、control 回执、断开语义）。
 */

const fetchMock = vi.fn();

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  readonly url: string;
  readonly protocol: string;
  readonly sent: string[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  onclose?: (event: { code: number; reason: string }) => void;

  constructor(url: string | URL, protocols?: string | string[]) {
    this.url = String(url);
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

  serverClose(code: number, reason: string): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1000, reason: '' });
  }
}

const sentJson = (socket: FakeWebSocket): Array<Record<string, unknown>> =>
  socket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('interactionsApi HTTP 命令', () => {
  it('state 走 GET 且路径编码 resourceId', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ resourceId: 'r 1', controlMode: 'agent' }));
    await interactionsApi.state('r 1');
    const [url, init] = fetchMock.mock.calls[0];
    expect(new URL(String(url), 'http://localhost').pathname).toBe(
      '/api/v1/interactions/r%201/state'
    );
    expect(init.method).toBe('GET');
  });

  it('events 把 cursor/limit 转为查询参数', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ events: [], nextCursor: null }));
    await interactionsApi.events('r1', { cursor: 'c1', limit: 50 });
    const url = new URL(String(fetchMock.mock.calls[0][0]), 'http://localhost');
    expect(url.pathname).toBe('/api/v1/interactions/r1/events');
    expect(url.searchParams.get('cursor')).toBe('c1');
    expect(url.searchParams.get('limit')).toBe('50');
  });

  it('view 协商携带 clientKind 与 presentation', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        transport: 'cdp-screencast',
        ticketRef: 't1',
        expiresAt: '',
        presentationFeatures: []
      })
    );
    const session = await interactionsApi.view('r1', {
      clientKind: 'web',
      presentation: {
        pointer: true,
        keyboard: true,
        touch: false,
        viewport: { width: 800, height: 600 },
        rendersImages: true
      }
    });
    expect(session.ticketRef).toBe('t1');
    const [url, init] = fetchMock.mock.calls[0];
    expect(new URL(String(url), 'http://localhost').pathname).toBe('/api/v1/interactions/r1/view');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toMatchObject({ clientKind: 'web' });
  });

  it('action 以 POST 提交动作与 controllerToken', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ refused: { at: 'control_boundary', code: 'x', message: '' } })
    );
    const outcome = await interactionsApi.action('r1', {
      action: { kind: 'activate', target: { observationId: 'o1', targetRef: 'n1', revision: 3 } },
      controllerToken: 'tok'
    });
    expect(outcome).toEqual({ refused: { at: 'control_boundary', code: 'x', message: '' } });
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(init.body))).toMatchObject({
      controllerToken: 'tok',
      action: { kind: 'activate' }
    });
  });

  it('listResources 走属主发现面，kind 作为查询参数', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        resources: [
          {
            resourceId: 'r1',
            kind: 'browser',
            status: 'active',
            fence: 3,
            createdAt: '',
            updatedAt: ''
          }
        ]
      })
    );
    const withKind = await interactionsApi.listResources('browser');
    expect(withKind.resources[0]).toMatchObject({ resourceId: 'r1', kind: 'browser' });
    expect(
      new URL(String(fetchMock.mock.calls[0][0]), 'http://localhost').searchParams.get('kind')
    ).toBe('browser');
    fetchMock.mockResolvedValueOnce(jsonResponse({ resources: [] }));
    await interactionsApi.listResources();
    expect(
      new URL(String(fetchMock.mock.calls[1][0]), 'http://localhost').searchParams.get('kind')
    ).toBeNull();
    // ④-2 显式会话面：sessionId 作为查询参数下发（服务端按会话过滤）。
    fetchMock.mockResolvedValueOnce(jsonResponse({ resources: [] }));
    await interactionsApi.listResources(undefined, 'sess-9');
    const sessionUrl = new URL(String(fetchMock.mock.calls[2][0]), 'http://localhost');
    expect(sessionUrl.searchParams.get('sessionId')).toBe('sess-9');
    expect(sessionUrl.searchParams.get('kind')).toBeNull();
    // kind 与 sessionId 可组合。
    fetchMock.mockResolvedValueOnce(jsonResponse({ resources: [] }));
    await interactionsApi.listResources('browser', 'sess-9');
    const both = new URL(String(fetchMock.mock.calls[3][0]), 'http://localhost');
    expect(both.searchParams.get('sessionId')).toBe('sess-9');
    expect(both.searchParams.get('kind')).toBe('browser');
  });

  it('observe 压缩服务端 Observation 为客户端词汇', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        observationId: 'obs-1',
        targetRef: 'target-1',
        revision: 7,
        parts: [
          {
            mode: 'dom',
            nodes: [
              { ref: 'dom:a', role: 'button', name: '提交' },
              { ref: 'dom:b', role: 'textbox', name: '姓名' },
              { role: 'link' }
            ]
          },
          { mode: 'image', frameRef: 'f' }
        ]
      })
    );
    const observed = await interactionsApi.observe('r1', ['dom']);
    expect(observed).toEqual({
      observationId: 'obs-1',
      targetRef: 'target-1',
      revision: 7,
      dom: {
        observationId: 'obs-1',
        revision: 7,
        nodes: [
          { ref: 'dom:a', role: 'button', name: '提交' },
          { ref: 'dom:b', role: 'textbox', name: '姓名' }
        ]
      },
      hasImage: true
    });
    const url = new URL(String(fetchMock.mock.calls[0][0]), 'http://localhost');
    expect(url.pathname).toBe('/api/v1/interactions/r1/observe');
    expect(url.searchParams.get('modes')).toBe('dom');
  });

  it('interactionFrameUrl 指向属主帧字节端点并编码附件 id', () => {
    expect(interactionFrameUrl('r 1', 'att/x')).toBe('/api/v1/interactions/r%201/frames/att%2Fx');
  });
});

describe('InteractionLaneClient', () => {
  it('以子协议连接，watch 凭票入场，admitted 后 resolve', async () => {
    const onWatchResult = vi.fn();
    const client = new InteractionLaneClient('r1', { onWatchResult });
    const opening = client.open('ticket-1', null);
    const socket = FakeWebSocket.instances[0]!;
    expect(socket.protocol).toBe(INTERACTION_VIEW_PROTOCOL);
    socket.serverOpen();
    expect(sentJson(socket)[0]).toEqual({
      wireVersion: 1,
      lane: 'watch',
      resourceId: 'r1',
      ticketRef: 'ticket-1',
      cursor: null
    });
    socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
    await expect(opening).resolves.toBeUndefined();
    expect(onWatchResult).toHaveBeenCalledWith(true, undefined);
  });

  it('被拒的 watch_result 令 open 拒绝并给出中文原因而不是原始拒绝码', async () => {
    const onClose = vi.fn();
    const client = new InteractionLaneClient('r1', { onClose });
    const opening = client.open('ticket-dead');
    const socket = FakeWebSocket.instances[0]!;
    socket.serverOpen();
    socket.receive({
      wireVersion: 1,
      lane: 'watch_result',
      resourceId: 'r1',
      admitted: false,
      refused: 'ticket_fence_stale'
    });
    await expect(opening).rejects.toThrow('观看被拒绝：控制权已改变，请重新连接画面。');
    await expect(opening).rejects.not.toThrow(/ticket_fence_stale/);
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    ['ticket_unknown', '观看凭据无效，请重新连接画面。'],
    ['ticket_expired', '观看凭据已过期，请重新连接画面。'],
    ['ticket_resource_mismatch', '观看凭据与当前资源不匹配，请重新连接画面。'],
    ['ticket_account_mismatch', '观看凭据与当前账号不匹配，请重新连接画面。']
  ])('把观看拒绝码 %s 说成中文', async (refused, expected) => {
    const client = new InteractionLaneClient('r1', {});
    const opening = client.open('ticket-dead');
    const socket = FakeWebSocket.instances[0]!;
    socket.serverOpen();
    socket.receive({
      wireVersion: 1,
      lane: 'watch_result',
      resourceId: 'r1',
      admitted: false,
      refused
    });
    await expect(opening).rejects.toThrow(`观看被拒绝：${expected}`);
  });

  it('把通道关闭的英文原因说成中文而不是泄露服务端原文', async () => {
    const client = new InteractionLaneClient('r1', {});
    const opening = client.open('ticket-1');
    const socket = FakeWebSocket.instances[0]!;
    socket.serverOpen();
    socket.serverClose(1008, 'fence moved; renegotiate the view ticket');
    await expect(opening).rejects.toThrow('交互画面连接已关闭：控制权已改变，请重新连接画面。');
    await expect(opening).rejects.not.toThrow(/fence moved|renegotiate/);
  });

  it('view 帧抵达后可读元数据，ack 回传 upToFrameId', async () => {
    const frames: unknown[] = [];
    const client = new InteractionLaneClient('r1', {
      onFrame: (frame) => frames.push(frame)
    });
    const opening = client.open('t');
    const socket = FakeWebSocket.instances[0]!;
    socket.serverOpen();
    socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
    await opening;
    socket.receive({
      wireVersion: 1,
      lane: 'view',
      resourceId: 'r1',
      frameId: 9,
      revision: 4,
      dataRef: 'att-9',
      mimeType: 'image/png',
      byteSize: 1024,
      frameRef: 'cdp:r1:9',
      transform: {
        transformRevision: 4,
        origin: { x: 0, y: 0 },
        scale: 0.5,
        rotation: '0',
        capturedWidthPx: 400,
        capturedHeightPx: 300,
        logicalWidth: 800,
        logicalHeight: 600
      },
      missed: 2,
      capturedAt: '2026-10-14T00:00:00Z'
    });
    expect(frames).toEqual([
      {
        frameId: 9,
        revision: 4,
        dataRef: 'att-9',
        mimeType: 'image/png',
        byteSize: 1024,
        frameRef: 'cdp:r1:9',
        transformRevision: 4,
        capturedWidthPx: 400,
        capturedHeightPx: 300,
        logicalWidth: 800,
        logicalHeight: 600,
        missed: 2,
        capturedAt: '2026-10-14T00:00:00Z'
      }
    ]);
    client.ack(9);
    expect(sentJson(socket).at(-1)).toEqual({
      wireVersion: 1,
      lane: 'ack',
      resourceId: 'r1',
      upToFrameId: 9
    });
  });

  it('sendControl 回执 requestKey 并把 control_result 归位到回调', async () => {
    const results: unknown[] = [];
    const client = new InteractionLaneClient('r1', {
      onControlResult: (requestKey, settled, execution) =>
        results.push({ requestKey, settled, execution })
    });
    const opening = client.open('t');
    const socket = FakeWebSocket.instances[0]!;
    socket.serverOpen();
    socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
    await opening;

    const requestKey = client.sendControl('tok', {
      kind: 'activate',
      target: { observationId: 'o1', targetRef: 'n1', revision: 1 }
    });
    expect(sentJson(socket).at(-1)).toMatchObject({
      lane: 'control',
      controllerToken: 'tok',
      requestKey
    });
    socket.receive({
      wireVersion: 1,
      lane: 'control_result',
      resourceId: 'r1',
      requestKey,
      settled: true,
      execution: 'completed'
    });
    expect(results).toEqual([{ requestKey, settled: true, execution: 'completed' }]);
  });

  it('服务端断开上报 code/reason；己方关闭不上报', async () => {
    const closed: Array<[number, string]> = [];
    const client = new InteractionLaneClient('r1', {
      onClose: (code, reason) => closed.push([code, reason])
    });
    const opening = client.open('t');
    const socket = FakeWebSocket.instances[0]!;
    socket.serverOpen();
    socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
    await opening;

    socket.serverClose(1008, 'fence moved');
    expect(closed).toEqual([[1008, 'fence moved']]);

    client.open('t2');
    const reopened = FakeWebSocket.instances[1]!;
    reopened.serverOpen();
    reopened.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
    await Promise.resolve();
    client.close();
    expect(closed).toHaveLength(1);
  });

  it('丢弃不合线协议的消息（wireVersion/lane 未知）', async () => {
    const frames: unknown[] = [];
    const client = new InteractionLaneClient('r1', { onFrame: (frame) => frames.push(frame) });
    const opening = client.open('t');
    const socket = FakeWebSocket.instances[0]!;
    socket.serverOpen();
    socket.receive({ wireVersion: 2, lane: 'view', frameId: 1 });
    socket.receive({ wireVersion: 1, lane: 'something', frameId: 2 });
    socket.receive('not-json');
    socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
    await opening;
    expect(frames).toHaveLength(0);
  });
});

describe('native observation presentation', () => {
  it('keeps native target refs and excludes read-only static display values from the action picker', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        observationId: 'native-observation',
        revision: 4,
        parts: [
          {
            mode: 'ax',
            nodes: [
              { ref: 's00000001:1', axRole: 'AXButton', label: '7', supportedActions: ['AXPress'] },
              {
                ref: 'static:4:2',
                axRole: 'AXStaticText',
                valuePreview: '73',
                supportedActions: []
              }
            ]
          }
        ]
      })
    );
    const observed = await interactionsApi.observe('native-resource', ['dom']);
    expect(observed.dom).toEqual({
      observationId: 'native-observation',
      revision: 4,
      nodes: [{ ref: 's00000001:1', role: 'AXButton', name: '7' }]
    });
  });
});

it('names a stalled view negotiation in the UI language after its deadline', async () => {
  vi.useFakeTimers();
  try {
    fetchMock.mockImplementationOnce(() => new Promise(() => {}));
    const pending = interactionsApi.view('r1', {
      clientKind: 'web',
      presentation: {
        pointer: true,
        keyboard: true,
        touch: false,
        viewport: { width: 800, height: 600 },
        rendersImages: true
      }
    });
    const rejected = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(15000);
    const error = await rejected;
    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).message).toBe('请求超时，请重试。');
    expect((error as DOMException).message).not.toContain('Request deadline exceeded');
  } finally {
    vi.useRealTimers();
  }
});

it('bounds a stalled watch handshake and closes the old socket before retry', async () => {
  vi.useFakeTimers();
  try {
    const client = new InteractionLaneClient('r1', {});
    const opening = expect(client.open('ticket-1')).rejects.toThrow('连接交互画面超时');
    await vi.advanceTimersByTimeAsync(15000);
    await opening;
    expect(FakeWebSocket.instances[0]!.readyState).toBe(FakeWebSocket.CLOSED);
    const retry = client.open('ticket-2');
    const socket = FakeWebSocket.instances[1]!;
    socket.serverOpen();
    socket.receive({ wireVersion: 1, lane: 'watch_result', resourceId: 'r1', admitted: true });
    await retry;
    client.close();
  } finally {
    vi.useRealTimers();
  }
});

describe('interaction lane close reason localization', () => {
  it('maps Chinese server close reasons to user-facing text without leaking the raw reason', async () => {
    expect(interactionLaneCloseReasonText('控制权已改变，请重新协商画面凭据')).toBe(
      '控制权已改变，请重新连接画面。'
    );
    expect(interactionLaneCloseReasonText('授权已撤销，请重新协商画面凭据')).toBe(
      '资源使用权限已撤销，请重新连接画面。'
    );
    expect(interactionLaneCloseReasonText('无法识别的画面通道消息')).toBe(
      '画面通道收到无法识别的消息，请重新连接画面。'
    );
    expect(interactionLaneCloseReasonText('需要 interaction 画面子协议')).toBe(
      '画面通道协议不匹配，请重新连接画面。'
    );
    expect(interactionLaneCloseReasonText('消息过大')).toBe('画面通道消息过大，请重新连接画面。');
    const client = new InteractionLaneClient('r1', {});
    const opening = client.open('ticket-1');
    const socket = FakeWebSocket.instances[0]!;
    socket.serverOpen();
    socket.serverClose(1008, '授权已撤销，请重新协商画面凭据');
    await expect(opening).rejects.toThrow(
      '交互画面连接已关闭：资源使用权限已撤销，请重新连接画面。'
    );
    await expect(opening).rejects.not.toThrow(/重新协商画面凭据/);
  });

  it('treats revoked Chinese close reasons as access loss', () => {
    expect(
      interactionLaneAccessLost(
        new InteractionLaneCloseError('closed', 1008, '授权已撤销，请重新协商画面凭据')
      )
    ).toBe(true);
    expect(
      interactionLaneAccessLost(
        new InteractionLaneCloseError('closed', 1008, '控制权已改变，请重新协商画面凭据')
      )
    ).toBe(false);
  });
});
