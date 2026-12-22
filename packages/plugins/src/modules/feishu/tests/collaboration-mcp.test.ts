import { expect, it } from 'vitest';
import type { ConnectorExec } from '@keeco/connections';
import { catalogByName } from '../provider/catalog.js';
import { createFeishuMcpConnector } from '../provider/mcp.js';

const connector = createFeishuMcpConnector();
const board = 'board.whiteboard.node.create';
const nodes = [
  { x: -50, y: 2, text: '安排' },
  { x: 120, y: 90, text: '验收' }
];
const target = { path: { whiteboard_id: 'Ru8nwrWFOhEmaFbEU2VbPRsHcxb' }, data: { nodes } };
const meeting_id = '7011030664708603907';
const note_id = '6943848821689040898';
const byNumber = { meeting_no: '146453285', start_time: '1796000000', end_time: '1796100000' };

function fixture(name: string, reply: (url: URL) => unknown) {
  const tool = catalogByName.get(name)!;
  const requests: Request[] = [];
  const exec: ConnectorExec = {
    signal: new AbortController().signal,
    authority: { runId: 'run', callId: 'call', idempotencyKey: 'collaboration-replay' },
    markEffectStarted() {},
    fetch: Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        const request = new Request(url, init);
        requests.push(request);
        const endpoint = new URL(request.url);
        expect(endpoint.origin).toBe('https://open.feishu.cn');
        expect(request.redirect).toBe('manual');
        expect(request.headers.has('authorization')).toBe(false);
        return Response.json({ code: 0, data: reply(endpoint) });
      },
      { boundOrigins: ['https://open.feishu.cn'] }
    )
  };
  return {
    requests,
    call: (args: unknown, route = 'catalog-read', grantedScopes = tool.scopes[0]!) =>
      connector.invoke(
        route,
        { name, arguments: args },
        {
          ...exec,
          grant: { grantedScopes, enabledOperations: [], disabledModules: ['mcp-auto'] }
        }
      )
  };
}

it('appends only plain text, preserving board contents and binding the receipt to the sealed write', async () => {
  const ids = ['o2:27', 'a2:4'];
  const f = fixture(board, (url) => ({ client_token: url.searchParams.get('client_token'), ids }));
  await expect(f.call(target)).rejects.toThrow();
  await expect(f.call(target, 'catalog-write', ['board:whiteboard:node:read'])).rejects.toThrow();
  for (const input of [
    { ...target, path: { whiteboard_id: '../other-board' } },
    { ...target, params: { client_token: 'user-controlled' } },
    { ...target, data: { nodes, overwrite: true } },
    ...[{ type: 'image' }, { text: ' ' }, { text: 'a'.repeat(1025) }, { x: -132071 }].map(
      (change) => ({ ...target, data: { nodes: [{ ...nodes[0], ...change }] } })
    )
  ])
    await expect(f.call(input, 'catalog-write')).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
  for (let i = 0; i < 2; i++)
    await expect(f.call(target, 'catalog-write')).resolves.toMatchObject({
      structuredContent: { whiteboard_id: target.path.whiteboard_id, ids }
    });
  const first = f.requests[0]!;
  expect(first.method).toBe('POST');
  expect(first.url).toBe(f.requests[1]!.url);
  const url = new URL(first.url);
  expect(url.pathname).toBe(
    '/open-apis/board/v1/whiteboards/' + target.path.whiteboard_id + '/nodes'
  );
  expect(url.searchParams.get('client_token')).toMatch(/^[a-f0-9-]{36}$/);
  expect(await first.json()).toEqual({
    overwrite: false,
    nodes: nodes.map(({ x, y, text }) => ({ type: 'text_shape', x, y, text: { text } }))
  });
});

it('does not confirm partial, duplicate or unrelated board writes', async () => {
  for (const ids of [['n:1'], ['n:1', 'n:1'], ['n:1', 'n:2']]) {
    const f = fixture(board, (url) => ({
      client_token: ids[1] === 'n:2' ? 'different' : url.searchParams.get('client_token'),
      ids
    }));
    await expect(f.call(target, 'catalog-write')).rejects.toMatchObject({
      code: 'connector_effect_unknown'
    });
    expect(f.requests).toHaveLength(1);
  }
});

it('resolves an exact meeting number with either user scope and omits passcodes and join links', async () => {
  const brief = { id: meeting_id, meeting_no: byNumber.meeting_no, note_id };
  const f = fixture('vc.meeting.list_by_no', () => ({
    meeting_briefs: [{ ...brief, password: 'private', url: 'https://example.com/join' }],
    has_more: true,
    page_token: 'next'
  }));
  for (const change of [
    { meeting_no: '123' },
    { end_time: byNumber.start_time },
    { page_size: 51 }
  ])
    await expect(f.call({ params: { ...byNumber, ...change } })).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
  for (const scope of ['vc:meeting.meetingid:read', 'vc:meeting:readonly']) {
    const result = await f.call({ params: byNumber }, 'catalog-read', [scope]);
    expect(result).toMatchObject({
      structuredContent: { meeting_briefs: [brief], page_token: 'next' }
    });
    expect(JSON.stringify(result)).not.toMatch(/password|private|example\.com/);
  }
  expect(f.requests[0]!.url).toBe(
    'https://open.feishu.cn/open-apis/vc/v1/meetings/list_by_no?' + new URLSearchParams(byNumber)
  );
  const mismatch = fixture('vc.meeting.list_by_no', () => ({
    has_more: false,
    meeting_briefs: [{ ...brief, meeting_no: '987654321' }]
  }));
  await expect(mismatch.call({ params: byNumber })).rejects.toThrow();
});

it('FS-T266 FS-T267 reads separate instances of a recurring meeting without disclosing join details', async () => {
  const sessions = [
    { id: meeting_id, start_time: '1796001000', end_time: '1796004600' },
    { id: '7011030664708603908', start_time: '1796087400', end_time: '1796091000' }
  ];
  const meeting_no = byNumber.meeting_no;
  const brief = fixture('vc.meeting.list_by_no', () => ({
    meeting_briefs: sessions.map(({ id }) => ({ id, meeting_no })),
    has_more: false
  }));
  const result = (await brief.call({ params: byNumber })) as {
    structuredContent: { meeting_briefs: { id: string }[] };
  };
  const details = fixture('vc.meeting.get', (url) => ({
    meeting: {
      ...sessions.find((entry) => url.pathname.endsWith('/' + entry.id)),
      meeting_no,
      password: 'private',
      url: 'https://example.com/join',
      participants: [{ id: 'ou_member', is_host: true }]
    }
  }));
  const path = { meeting_id };
  await expect(
    details.call({ path }, 'catalog-read', ['vc:meeting.meetingid:read'])
  ).rejects.toMatchObject({ code: 'feishu_mcp_not_available' });
  expect(details.requests).toHaveLength(0);
  for (const [i, { id }] of result.structuredContent.meeting_briefs.entries()) {
    const detail = await details.call({ path: { meeting_id: id } });
    expect(detail).toMatchObject({
      structuredContent: { meeting: { ...sessions[i], meeting_no } }
    });
    expect(JSON.stringify(detail)).not.toMatch(/private|join|ou_member/);
  }
  expect(details.requests).toHaveLength(2);
  await expect(details.call({ path, params: { with_participants: true } })).resolves.toMatchObject({
    structuredContent: { meeting: { participants: [{ id: 'ou_member', is_host: true }] } }
  });
});

it('FS-T266 rejects a mismatched meeting and separates artifact queries from attendance', async () => {
  const path = { meeting_id };
  const related_artifacts = { note_doc_token: 'doc_1', verbatim_doc_token: '' };
  const details = fixture('vc.meeting.get', () => ({ meeting: { id: '123' }, related_artifacts }));
  await expect(
    details.call({ path, params: { query_mode: 1, with_participants: true } })
  ).rejects.toThrow();
  expect(details.requests).toHaveLength(0);
  await expect(details.call({ path })).rejects.toMatchObject({ code: 'feishu_response_invalid' });
  const artifacts = await details.call({ path, params: { query_mode: 1 } });
  expect(artifacts).toMatchObject({ structuredContent: { related_artifacts } });
  expect(JSON.stringify(artifacts)).not.toContain('123');
});

it('searches user-visible meeting records by participant and time as a read-only POST', async () => {
  const data = {
    query: '周会',
    meeting_filter: {
      participant_ids: ['ou_member'],
      start_time: {
        start_time: '2026-12-10T09:00:00+08:00',
        end_time: '2026-12-11T09:00:00+08:00'
      }
    }
  };
  const result = { total: 1, has_more: false, items: [{ id: meeting_id, display_info: '周会' }] };
  const f = fixture('vc.meeting.search', () => result);
  await expect(f.call({ data }, 'catalog-write')).rejects.toThrow();
  await expect(f.call({ data }, 'catalog-read', ['vc:meeting:readonly'])).rejects.toThrow();
  await expect(f.call({ data: {} })).rejects.toThrow();
  await expect(f.call({ data, params: { page_size: 31 } })).rejects.toThrow();
  await expect(f.call({ data, params: { page_token: 'a+b' } })).resolves.toMatchObject({
    structuredContent: result
  });
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]!.url).toBe(
    'https://open.feishu.cn/open-apis/vc/v1/meetings/search?page_token=a%2Bb'
  );
  expect(f.requests[0]!.method).toBe('POST');
  expect(await f.requests[0]!.json()).toEqual(data);
});

it('requires separate scopes for the recording and note and rejects non-Feishu playback URLs', async () => {
  const recording = {
    url: 'https://meetings.feishu.cn/minutes/obcn37dxcftoc3656rgyejm7',
    duration: '30000'
  };
  const f = fixture('vc.meeting.recording.get', () => ({ recording }));
  const input = { path: { meeting_id } };
  await expect(f.call(input, 'catalog-read', ['vc:meeting:readonly'])).rejects.toThrow();
  await expect(f.call({ path: { meeting_id: '../search' } })).rejects.toThrow();
  await expect(f.call(input)).resolves.toMatchObject({ structuredContent: { recording } });
  expect(f.requests[0]!.url).toBe(
    'https://open.feishu.cn/open-apis/vc/v1/meetings/' + meeting_id + '/recording'
  );
  const invalid = fixture('vc.meeting.recording.get', () => ({
    recording: { ...recording, url: recording.url.replace('.cn/', '.cn.example/') }
  }));
  await expect(invalid.call(input)).rejects.toThrow();

  const create_time = '1796000000';
  const note = {
    create_time,
    artifacts: [{ artifact_type: 2, create_time, doc_token: 'visible-doc' }]
  };
  const notes = fixture('vc.note.get', () => ({ note }));
  await expect(
    notes.call({ path: { note_id } }, 'catalog-read', ['vc:record:readonly'])
  ).rejects.toThrow();
  await expect(notes.call({ path: { note_id } })).resolves.toMatchObject({
    structuredContent: { note }
  });
  expect(notes.requests[0]!.url).toBe(
    'https://open.feishu.cn/open-apis/vc/v1/notes/' + note_id + '?user_id_type=open_id'
  );
});
