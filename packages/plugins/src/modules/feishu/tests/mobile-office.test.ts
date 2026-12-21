import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { mobileOfficeReads } from '../mobile-office.js';

type Data = Record<string, unknown>;
const site = 'https://acme.feishu.cn';
const secret = 'not-for-conversation';
const meetingId = '7011030664708603907';
const noteId = '6943848821689040898';
const minuteToken = 'obcn37dxcftoc3656rgyejm7';
const meetingNo = '146453285';
const meeting = { id: meetingId, meeting_no: meetingNo, topic: '季度复盘', note_id: noteId };
const node = {
  node_token: 'wk1',
  space_id: '111',
  obj_type: 'docx',
  obj_token: 'dc1',
  title: '成本计划',
  has_child: false
};
const link = (resource: string) => site + '/' + resource + '?share_token=' + secret;
const tool = (name: string) => mobileOfficeReads.find((entry) => entry.id === 'feishu-' + name)!;

async function read(name: string, input: Data, data: Data, path?: string, body?: Data) {
  const operation = tool(name);
  const request = vi.fn(async (_path: string, _body?: Data) => ({
    code: 0,
    data: { ...data, access_token: secret }
  }));
  const result = await operation.read(operation.schema.parse(input), request, 'ou_me');
  expect(request).toHaveBeenCalledTimes(1);
  if (path) expect(request.mock.calls[0]).toEqual([path, body]);
  expect(JSON.stringify([request.mock.calls, result])).not.toContain(secret);
  return result;
}

it('exposes distinct strict JSON input schemas and only narrow read permissions', () => {
  const expected: Record<string, string[]> = {
    docs: ['docx:document:readonly'],
    wiki: ['wiki:node:read', 'wiki:space:retrieve', 'wiki:node:retrieve'],
    drive: ['space:document:retrieve', 'search:docs:read'],
    sheets: ['sheets:spreadsheet:readonly'],
    base: ['base:table:read', 'base:field:read', 'base:record:retrieve'],
    meetings: [
      'vc:meeting.meetingid:read',
      'vc:meeting.meetingevent:read',
      'vc:record:readonly',
      'vc:note:read',
      'vc:meeting.search:read'
    ],
    minutes: [
      'minutes:minutes.search:read',
      'minutes:minutes.basic:read',
      'minutes:minutes.artifacts:read'
    ]
  };
  expect(new Set(mobileOfficeReads.map((t) => t.id)).size).toBe(20);
  for (const entry of mobileOfficeReads) {
    expect(entry.scopes).toHaveLength(1);
    expect(expected[entry.group]).toContain(entry.scopes[0]);
    expect(z.toJSONSchema(entry.schema, { io: 'input' })).toMatchObject({
      type: 'object',
      additionalProperties: false
    });
    expect(entry.schema.safeParse({ access_token: secret, url: site }).success).toBe(false);
  }
});

describe('read only the requested document, directory and page', () => {
  it('resolves an authorized wiki node before a separate document read and resumes across emoji', async () => {
    const hit = await read(
      'workspace.get-wiki-node',
      { nodeToken: link('wiki/wk1') },
      { node: { ...node, creator: secret } },
      'wiki/v2/spaces/get_node?token=wk1'
    );
    expect(hit).toEqual(node);
    const content = '甲'.repeat(5999) + '😀金额见附表';
    const first = await read(
      'workspace.read-document',
      { documentId: hit.obj_token },
      { content },
      'docx/v1/documents/dc1/raw_content'
    );
    expect(first).toEqual({ documentId: 'dc1', content: '甲'.repeat(5999), nextOffset: 5999 });
    const second = await read(
      'workspace.read-document',
      { documentId: link('docx/dc1'), offset: first.nextOffset },
      { content },
      'docx/v1/documents/dc1/raw_content'
    );
    expect(second).toEqual({ documentId: 'dc1', content: '😀金额见附表', nextOffset: null });
  });

  it('reads a bounded paragraph preview without link or author metadata', async () => {
    const items = [
      {
        block_id: 'b1',
        block_type: 2,
        text: { elements: [{ text_run: { content: '核对余额', url: secret } }] }
      }
    ];
    const data = { items, has_more: true, page_token: 'next' };
    expect(
      await read(
        'workspace.list-document-blocks',
        { documentId: 'dc1', pageSize: 1 },
        data,
        'docx/v1/documents/dc1/blocks?page_size=1'
      )
    ).toEqual({
      documentId: 'dc1',
      blocks: [{ blockId: 'b1', blockType: 2, text: '核对余额' }],
      nextPageToken: 'next'
    });
  });

  it('lists spaces and children with encoded page tokens and verified ancestry', async () => {
    const space = { space_id: '111', name: '财务' };
    expect(
      await read(
        'workspace.list-wiki-spaces',
        {},
        { items: [space], has_more: false },
        'wiki/v2/spaces?page_size=20'
      )
    ).toEqual({ items: [space], nextPageToken: null });
    const args = { spaceId: '111', parentNodeToken: link('wiki/root'), pageToken: 'a+/=' };
    const child = { ...node, parent_node_token: 'root' };
    expect(
      await read(
        'workspace.list-wiki-nodes',
        args,
        { items: [child], has_more: false },
        'wiki/v2/spaces/111/nodes?parent_node_token=root&page_size=20&page_token=a%2B%2F%3D'
      )
    ).toEqual({
      spaceId: '111',
      items: [child],
      nextPageToken: null
    });
    await expect(
      read('workspace.list-wiki-nodes', args, {
        items: [{ ...child, space_id: '222' }],
        has_more: false
      })
    ).rejects.toThrow('feishu_response_invalid');
  });

  it('uses the drive cursor, omits root folder, and returns no signed file URL', async () => {
    const file = { name: '年度计划', type: 'docx', token: 'dc1' };
    const data = { files: [{ ...file, url: secret }], has_more: true, next_page_token: 'more' };
    expect(
      await read('drive.list-files', {}, data, 'drive/v1/files?user_id_type=open_id&page_size=20')
    ).toEqual({ folderToken: null, files: [file], nextPageToken: 'more' });
    const folder = { folderToken: link('drive/folder/f1'), pageToken: 'more' };
    await read(
      'drive.list-files',
      folder,
      { files: [], has_more: false },
      'drive/v1/files?user_id_type=open_id&folder_token=f1&page_size=20&page_token=more'
    );
    await expect(read('drive.list-files', folder, data)).rejects.toThrow('feishu_response_invalid');
  });

  it('searches by title only and marks the end of the provider search window', async () => {
    const hit = { docs_type: 'docx', docs_token: 'dc1', title: '年报', url: secret };
    const result = await read(
      'drive.search-documents',
      { query: '年报', types: ['doc'], offset: 198 },
      { docs_entities: [hit], total: 250, has_more: true },
      'suite/docs-api/search/object',
      { search_key: '年报', docs_types: ['doc'], offset: 198, count: 1 }
    );
    expect(result).toEqual({
      files: [{ token: 'dc1', title: '年报', type: 'docx' }],
      total: 250,
      nextOffset: null,
      truncated: true
    });
    await expect(
      read('drive.search-documents', { query: '年报' }, { total: 5, has_more: true })
    ).rejects.toThrow('feishu_response_invalid');
  });
});

describe('use the selected worksheet and view', () => {
  it('lists sheets then reads the exact rectangle, including blank cells', async () => {
    const spreadsheetToken = link('sheets/s1');
    const sheets = [{ sheet_id: 'a1', title: '营收' }];
    expect(
      await read(
        'sheets.list-sheets',
        { spreadsheetToken },
        { sheets },
        'sheets/v3/spreadsheets/s1/sheets/query?user_id_type=open_id'
      )
    ).toEqual({ spreadsheetToken: 's1', sheets, nextOffset: null });
    const range = 'a1!Z4:AA5';
    const data = {
      spreadsheetToken: 's1',
      revision: 4,
      valueRange: {
        range,
        majorDimension: 'ROWS',
        values: [
          ['项目', '金额'],
          [null, 26]
        ]
      }
    };
    const path =
      'sheets/v2/spreadsheets/s1/values/a1!Z4%3AAA5?valueRenderOption=ToString&dateTimeRenderOption=FormattedString&user_id_type=open_id';
    expect(await read('sheets.read-sheet-range', { spreadsheetToken, range }, data, path)).toEqual(
      data
    );
    await expect(
      read('sheets.read-sheet-range', { spreadsheetToken, range: 'a1!A1:B2' }, data)
    ).rejects.toThrow('feishu_response_invalid');
    await expect(
      read(
        'sheets.read-sheet-range',
        { spreadsheetToken, range },
        { ...data, spreadsheetToken: 's2' }
      )
    ).rejects.toThrow('feishu_response_invalid');
  });

  it('selects data table, view and fields and hides attachment URLs and unrelated fields', async () => {
    const appToken = link('base/app1');
    const tableId = 'tbl1';
    const table = { table_id: tableId, name: '商机' };
    const field = { field_id: 'fld1', field_name: '客户', type: 1 };
    const path = 'bitable/v1/apps/app1/tables';
    expect(
      await read(
        'base.table-list',
        { appToken },
        { items: [table], has_more: false },
        path + '?user_id_type=open_id&page_size=20'
      )
    ).toMatchObject({ tables: [table] });
    expect(
      await read(
        'base.field-list',
        { appToken, tableId },
        { items: [field], has_more: false },
        path + '/tbl1/fields?user_id_type=open_id&page_size=20'
      )
    ).toMatchObject({ fields: [field] });
    const fieldNames = ['客户', '负责人', '附件', '合同号', '预算'];
    const fields = {
      客户: [{ text: '甲公司', url: secret }],
      负责人: [{ name: '李明', avatar_url: secret }],
      附件: [{ name: '提案', tmp_url: secret }],
      合同号: { unrecognized: secret },
      预算: 600,
      隐私: secret
    };
    const result = await read(
      'base.read-base-records',
      { appToken: appToken + '&table=tbl1&view=vew1', tableId, fieldNames },
      { items: [{ record_id: 'rec1', fields }], has_more: true, page_token: 'next' },
      path + '/tbl1/records/search?user_id_type=open_id&page_size=10',
      { view_id: 'vew1', field_names: fieldNames }
    );
    expect(result).toEqual({
      appToken: 'app1',
      tableId,
      viewId: 'vew1',
      nextPageToken: 'next',
      records: [
        {
          record_id: 'rec1',
          fields: { 客户: ['甲公司'], 负责人: ['李明'], 附件: ['提案'], 预算: 600 },
          omitted: ['合同号'],
          truncated: false
        }
      ]
    });
  });
});

describe('distinguish recurring meeting instances and separately authorized minutes', () => {
  const startTime = '2026-11-01T00:00:00+08:00';
  const endTime = '2026-11-02T00:00:00+08:00';
  const period = { start_time: startTime, end_time: endTime };
  it('searches past meetings then verifies the instance without revealing passwords or participants', async () => {
    const hit = { id: meetingId, display_info: meeting.topic };
    const result = await read(
      'vc.search',
      { query: '复盘', startTime, endTime },
      { items: [{ ...hit, password: secret }], has_more: false },
      'vc/v1/meetings/search?page_size=20',
      { query: '复盘', meeting_filter: { start_time: period } }
    );
    expect(result).toEqual({ items: [hit], nextPageToken: null });
    const data = { ...meeting, start_time: '1793520000', participant_count: '15' };
    expect(
      await read(
        'vc.get-meeting',
        { meetingId },
        { meeting: { ...data, password: secret, participants: [secret] } },
        'vc/v1/meetings/' + meetingId
      )
    ).toEqual(data);
    await expect(
      read('vc.get-meeting', { meetingId }, { meeting: { ...meeting, id: '789' } })
    ).rejects.toThrow('feishu_response_invalid');
  });

  it('keeps distinct instances of a shared number and rejects a different number', async () => {
    const input = { meetingNo, startTime: '1793520000', endTime: '1793606400' };
    const first = { ...meeting, id: '7011030664708603906' };
    const data = {
      meeting_briefs: [first, { ...meeting, password: secret, url: secret }],
      has_more: false
    };
    const result = await read(
      'vc.list-by-number',
      input,
      data,
      'vc/v1/meetings/list_by_no?meeting_no=146453285&start_time=1793520000&end_time=1793606400&page_size=20'
    );
    expect(result).toEqual({ items: [first, meeting], nextPageToken: null });
    await expect(
      read('vc.list-by-number', { ...input, meetingNo: '123456789' }, data)
    ).rejects.toThrow('feishu_response_invalid');
  });

  it('follows a verified recording to its minute and obtains separately authorized note references', async () => {
    const url = site + '/minutes/' + minuteToken;
    const recording = await read(
      'vc.get-recording',
      { meetingId },
      { recording: { url: url + '?share=' + secret, duration: '5000' } },
      'vc/v1/meetings/' + meetingId + '/recording'
    );
    expect(recording).toEqual({ url, meetingId, minuteToken, duration: '5000' });
    const minute = {
      token: minuteToken,
      title: '季度复盘',
      note_id: noteId,
      cover: secret,
      owner_id: secret
    };
    const info = await read(
      'minutes.detail',
      { minuteToken: recording.url },
      { minute },
      'minutes/v1/minutes/' + minuteToken
    );
    expect(info).toEqual({ minuteToken, title: '季度复盘', noteId });
    const note = {
      create_time: '1793520000',
      artifacts: [{ artifact_type: 1, create_time: '1793520010', doc_token: 'dc1' }]
    };
    expect(
      await read(
        'vc.get-note',
        { noteId: info.noteId },
        { note },
        'vc/v1/notes/' + noteId + '?user_id_type=open_id'
      )
    ).toEqual({ noteId, ...note });
    await expect(
      read(
        'vc.get-recording',
        { meetingId },
        { recording: { url: 'https://example.org/minutes/' + minuteToken, duration: '5000' } }
      )
    ).rejects.toThrow('feishu_response_invalid');
    await expect(
      read('minutes.detail', { minuteToken }, { minute: { ...minute, token: 'a'.repeat(24) } })
    ).rejects.toThrow('feishu_response_invalid');
  });

  it('searches by creation time then returns just the requested AI summary or todos', async () => {
    const hit = { token: minuteToken, display_info: '季度复盘' };
    const result = await read(
      'minutes.search',
      { startTime, endTime },
      { items: [{ ...hit, app_link: secret }], has_more: true, page_token: 'more' },
      'minutes/v1/minutes/search?page_size=20',
      { filter: { create_time: period }, sorter: 'create_time_desc' }
    );
    expect(result).toEqual({ items: [hit], nextPageToken: 'more' });
    const data = {
      summary: '明天交稿',
      minute_todos: [{ content: '确认交付时间', user: secret }, { text: '安排评审' }],
      transcript: secret
    };
    const path = 'minutes/v1/minutes/' + minuteToken + '/artifacts';
    expect(await read('minutes.artifacts', { minuteToken }, data, path)).toEqual({
      minuteToken,
      summary: data.summary,
      nextOffset: null
    });
    expect(await read('minutes.artifacts', { minuteToken, part: 'todos' }, data, path)).toEqual({
      minuteToken,
      todos: ['确认交付时间', '安排评审'],
      nextOffset: null
    });
    expect(await read('minutes.artifacts', { minuteToken }, {})).toEqual({
      minuteToken,
      summary: null
    });
  });
});

it.each<[string, Data]>([
  ['workspace.read-document', { documentId: 'https://acme.feishu.cn.evil.org/docx/doc' }],
  ['workspace.read-document', { documentId: 'https://other@acme.feishu.cn/docx/doc' }],
  ['workspace.read-document', { documentId: link('wiki/wk1') }],
  ['workspace.read-document', { documentId: '../../auth' }],
  ['workspace.get-wiki-node', { nodeToken: 'http://acme.feishu.cn/wiki/wk1' }],
  ['workspace.list-wiki-spaces', { pageSize: 21 }],
  ['drive.list-files', { folderToken: 'https://acme.feishu.cn/drive/folder/f1%2Fetc' }],
  ['drive.search-documents', { query: '计划', offset: 199 }],
  ['sheets.read-sheet-range', { spreadsheetToken: 's1', range: 's1!Z1:A2' }],
  ['sheets.read-sheet-range', { spreadsheetToken: 's1', range: 's1!A1:B51' }],
  ['base.read-base-records', { appToken: site + '/base/app1?table=tbl2', tableId: 'tbl1' }],
  [
    'base.read-base-records',
    { appToken: site + '/base/app1?view=mine', tableId: 'tbl1', viewId: 'other' }
  ],
  ['base.read-base-records', { appToken: 'app1', tableId: 'tbl1', body: {} }],
  ['vc.list-by-number', { meetingNo, startTime: '1793520000', endTime: '1793519999' }],
  ['vc.search', { query: '会议', startTime: '2026-10-01T00:00:00Z' }],
  ['minutes.search', {}],
  ['minutes.detail', { minuteToken: 'short' }]
])('rejects invalid %s requests before reading any data', async (name, input) => {
  const request = vi.fn();
  await expect(tool(name).read(input, request, 'ou_me')).rejects.toThrow('feishu_invalid_input');
  expect(request).not.toHaveBeenCalled();
});

it('rejects provider errors, non-advancing cursors, malformed and mismatched pages', async () => {
  const operation = tool('workspace.get-wiki-node');
  const input = { nodeToken: 'wk1' };
  await expect(
    operation.read(input, async () => ({ code: 999, msg: secret, data: { node } }), 'ou_me')
  ).rejects.toThrow('feishu_response_invalid');
  await expect(
    read('workspace.get-wiki-node', input, { node: { ...node, node_token: 'wk2' } })
  ).rejects.toThrow('feishu_response_invalid');
  for (const data of [
    { items: [] },
    { items: [], has_more: true },
    { items: [], has_more: true, page_token: 'old' }
  ]) {
    await expect(read('workspace.list-wiki-spaces', { pageToken: 'old' }, data)).rejects.toThrow(
      'feishu_response_invalid'
    );
  }
});
