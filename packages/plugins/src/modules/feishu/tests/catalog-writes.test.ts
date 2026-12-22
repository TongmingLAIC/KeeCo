import { expect, it } from 'vitest';
import type { ConnectorExec } from '@keeco/connections';
import { buildCatalog, bundledCatalog, catalogByName } from '../provider/catalog.js';
import { createFeishuMcpConnector } from '../provider/mcp.js';

const connector = createFeishuMcpConnector();
const selection = {
  spreadsheetToken: 'sp1',
  sheetId: 'grid1',
  range: 'B2:C3',
  values: [
    ['日期', '金额'],
    ['周二', 75]
  ]
};
const sheet = {
  sheet_id: 'grid1',
  resource_type: 'sheet',
  grid_properties: { row_count: 30, column_count: 4 }
};
const update = {
  spreadsheetToken: 'sp1',
  updatedRange: 'grid1!B2:C3',
  updatedRows: 2,
  updatedColumns: 2,
  updatedCells: 4,
  revision: 5
};
const path = { app_token: 'base1', table_id: 'tbl1' };
const create = [{ fields: { 状态: '完成' } }, { fields: { 成本: 50, 已支付: false } }];
const ids = ['rec1', 'rec2'];
const records = create.map((entry, i) => ({ ...entry, record_id: ids[i] }));
const deletions = ids.map((record_id) => ({ record_id, deleted: true }));

function fixture(name: string, response: unknown, preflight: unknown = { sheet }) {
  const tool = catalogByName.get(name)!;
  const requests: Request[] = [];
  const exec: ConnectorExec = {
    signal: new AbortController().signal,
    authority: { runId: 'run', callId: 'call', idempotencyKey: 'local-test' },
    grant: { grantedScopes: tool.scopes[0]!, enabledOperations: [], disabledModules: ['mcp-auto'] },
    markEffectStarted() {},
    fetch: Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        const request = new Request(url, init);
        requests.push(request);
        expect(new URL(request.url).origin).toBe('https://open.feishu.cn');
        expect(request.redirect).toBe('manual');
        expect(request.headers.has('authorization')).toBe(false);
        return Response.json({
          code: 0,
          data: request.method === 'GET' ? preflight : response
        });
      },
      { boundOrigins: ['https://open.feishu.cn'] }
    )
  };
  return {
    requests,
    discover: () => connector.invoke('discover', { name }, exec),
    call: (args: unknown, route = 'catalog-sensitive', grant = exec.grant) =>
      connector.invoke(route, { name, arguments: args }, { ...exec, grant: grant! })
  };
}

it('checks live grid bounds before overwriting an exact rectangle, and validates the receipt', async () => {
  const f = fixture('sheets.values.write', update);
  await expect(f.discover()).resolves.toMatchObject({ risk: 'high-risk-write' });
  await expect(f.call(selection)).resolves.toMatchObject({ structuredContent: update });
  expect(f.requests.map((r) => [r.method, new URL(r.url).pathname])).toEqual([
    ['GET', '/open-apis/sheets/v3/spreadsheets/sp1/sheets/grid1'],
    ['PUT', '/open-apis/sheets/v2/spreadsheets/sp1/values']
  ]);
  expect(await f.requests[1]!.json()).toEqual({
    valueRange: { range: update.updatedRange, values: selection.values }
  });
  for (const grid of [
    { ...sheet, sheet_id: 'another' },
    { ...sheet, grid_properties: { row_count: 2, column_count: 4 } },
    { ...sheet, grid_properties: { row_count: 10, column_count: 2 } }
  ]) {
    const denied = fixture('sheets.values.write', update, { sheet: grid });
    await expect(denied.call(selection)).rejects.toMatchObject({
      code: 'feishu_write_range_denied'
    });
    expect(denied.requests.map((r) => r.method)).toEqual(['GET']);
  }
});

it('appends by inserting rows, reporting their actual position even after intervening data', async () => {
  const updates = { ...update, updatedRange: 'grid1!B7:C8' };
  const f = fixture('sheets.values.append', { spreadsheetToken: 'sp1', updates });
  await expect(f.call(selection, 'catalog-write')).resolves.toMatchObject({
    structuredContent: updates
  });
  expect(f.requests[1]!.method).toBe('POST');
  expect(f.requests[1]!.url).toBe(
    'https://open.feishu.cn/open-apis/sheets/v2/spreadsheets/sp1/values_append?insertDataOption=INSERT_ROWS'
  );
  const mismatched = fixture('sheets.values.append', {
    spreadsheetToken: 'sp1',
    updates: { ...updates, updatedRange: 'grid1!A7:B8' }
  });
  await expect(mismatched.call(selection, 'catalog-write')).rejects.toMatchObject({
    code: 'connector_effect_unknown'
  });
  expect(mismatched.requests).toHaveLength(2);
});

it('rejects mismatched dimensions, formulas, path overrides and caller-supplied grid evidence before sending', async () => {
  const f = fixture('sheets.values.write', update);
  for (const input of [
    { range: 'C3:B2' },
    { range: 'A1:B3' },
    { range: 'other!B2:C3' },
    { values: [[1], [2, 3]] },
    {
      values: [
        [' =IMPORTXML()', 1],
        [1, 2]
      ]
    },
    { sheetId: '../grid' },
    { rowCount: 10 },
    { params: { insertDataOption: 'OVERWRITE' } }
  ])
    await expect(f.call({ ...selection, ...input })).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
});

it('writes an explicit formula only with its own sensitive grant, validating every referenced cell', async () => {
  const name = 'sheets.values.write_formula';
  const input = {
    spreadsheetToken: 'sp1',
    sheetId: 'grid1',
    cell: 'D4',
    formula: '=SUM(B2:B3)+C2*0.5'
  };
  const receipt = {
    ...update,
    updatedRange: 'grid1!D4:D4',
    updatedRows: 1,
    updatedColumns: 1,
    updatedCells: 1
  };
  const f = fixture(name, receipt);
  await expect(f.call(input, 'catalog-write')).rejects.toThrow();
  await expect(
    f.call(input, 'catalog-sensitive', {
      grantedScopes: ['sheets:spreadsheet'],
      enabledOperations: [],
      disabledModules: [catalogByName.get(name)!.id]
    })
  ).rejects.toThrow();
  for (const formula of [
    '=SUM(D3:D6)',
    '=B1+other!A1',
    '=IMPORTRANGE("id","A1")',
    '=HYPERLINK("https://example.com")',
    '=SUM(A1:A20000)',
    '=A1+MAX(B2:B1)',
    '=A1+1;2',
    '=SUM(A1:B3)&""'
  ])
    await expect(f.call({ ...input, formula })).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
  await expect(f.call({ ...input, formula: '=E2' })).rejects.toMatchObject({
    code: 'feishu_write_range_denied'
  });
  await expect(f.call(input)).resolves.toMatchObject({ structuredContent: receipt });
  expect(f.requests.map((r) => r.method)).toEqual(['GET', 'GET', 'PUT']);
  expect(await f.requests[2]!.json()).toEqual({
    valueRange: {
      range: receipt.updatedRange,
      values: [[{ type: 'formula', text: input.formula }]]
    }
  });
});

const title = { field_name: '名称', type: 1 };
const choice = {
  field_name: '状态',
  type: 3,
  property: { options: [{ name: '待办' }, { name: '完成' }] }
};
it('creates a table with a supported index and verifies initial field and view receipts', async () => {
  const name = 'bitable.tables.create';
  const info = { table_id: 'tbl1', default_view_id: 'vew1', field_id_list: ['fld1', 'fld2'] };
  const f = fixture(name, info);
  const input = {
    path: { app_token: path.app_token },
    data: { table: { name: '工作安排', fields: [title, choice] } }
  };
  await expect(f.discover()).resolves.toMatchObject({ risk: 'write' });
  await expect(
    f.call(input, 'catalog-write', {
      grantedScopes: ['base:field:create', 'base:record:create'],
      enabledOperations: [],
      disabledModules: []
    })
  ).rejects.toThrow();
  for (const table of [
    { name: '含/分隔符' },
    { name: '表', fields: [] },
    { name: '表', fields: [choice] },
    { name: '表', fields: [title, title] }
  ])
    await expect(f.call({ ...input, data: { table } }, 'catalog-write')).rejects.toThrow();
  await expect(f.call(input, 'catalog-write')).resolves.toMatchObject({ structuredContent: info });
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]!.url).toBe('https://open.feishu.cn/open-apis/bitable/v1/apps/base1/tables');
  expect(await f.requests[0]!.json()).toEqual(input.data);
  await expect(
    fixture(name, { ...info, field_id_list: ['fld1'] }).call(input, 'catalog-write')
  ).rejects.toMatchObject({ code: 'connector_effect_unknown' });
});
it('accepts only plain Base fields and known option names, reusing the sealed field creation token', async () => {
  const name = 'bitable.fields.create';
  const input = { path, data: choice };
  const info = { field: { field_id: 'fld1', ...choice } };
  const f = fixture(name, info);
  for (const data of [
    { ...title, type: 20, property: { formula_expression: '1+1' } },
    { ...title, type: 18, property: { table_id: 'other' } },
    { ...title, type: 17 },
    { ...choice, property: { options: [{ name: '完成' }, { name: '完成' }] } },
    { ...choice, property: { options: [{ name: '完成', id: 'other' }] } },
    { ...choice, client_token: 'forged' }
  ])
    await expect(f.call({ path, data }, 'catalog-write')).rejects.toThrow();
  await expect(f.call(input, 'catalog-write')).resolves.toMatchObject({
    structuredContent: { field: { field_id: 'fld1', field_name: '状态', type: 3 } }
  });
  expect(f.requests).toHaveLength(1);
  const url = new URL(f.requests[0]!.url);
  expect(url.pathname).toBe('/open-apis/bitable/v1/apps/base1/tables/tbl1/fields');
  expect(url.searchParams.get('client_token')).toMatch(/^[0-9a-f-]{36}$/);
  const sameCall = fixture(name, info);
  await sameCall.call(input, 'catalog-write');
  expect(sameCall.requests[0]!.url).toBe(url.href);
  const mismatched = fixture(name, { field: { ...info.field, type: 1 } });
  await expect(mismatched.call(input, 'catalog-write')).rejects.toMatchObject({
    code: 'connector_effect_unknown'
  });
  expect(mismatched.requests).toHaveLength(1);
});

it.each([
  ['create', create, records, 'catalog-write'],
  ['update', records, [...records].reverse(), 'catalog-sensitive'],
  ['delete', ids, deletions, 'catalog-sensitive']
] as const)(
  'binds batch %s to its own scope, tool, route and target, returning only receipts',
  async (action, data, result, route) => {
    const name = 'bitable.records.batch_' + action;
    const f = fixture(name, { records: result });
    const input = { path, data: { records: data } };
    await expect(f.discover()).resolves.toMatchObject({
      capability: 'connector.feishu-mcp.' + route
    });
    await expect(f.call(input, 'catalog-read')).rejects.toThrow();
    await expect(
      f.call(input, route === 'catalog-write' ? 'catalog-sensitive' : 'catalog-write')
    ).rejects.toThrow();
    const grant = {
      enabledOperations: [],
      disabledModules: [],
      grantedScopes: ['base:record:read']
    };
    await expect(f.call(input, route, grant)).rejects.toThrow();
    await expect(
      f.call(input, route, {
        ...grant,
        grantedScopes: ['base:record:' + action],
        disabledModules: [catalogByName.get(name)!.id]
      })
    ).rejects.toThrow();
    const output = await f.call(input, route);
    expect(output).toMatchObject({
      structuredContent: {
        records: expect.arrayContaining(
          ids.map((record_id) => ({ record_id, ...(action === 'delete' ? { deleted: true } : {}) }))
        )
      }
    });
    expect(f.requests).toHaveLength(1);
    const request = f.requests[0]!;
    const url = new URL(request.url);
    expect(request.method).toBe('POST');
    expect(url.pathname).toBe(
      '/open-apis/bitable/v1/apps/base1/tables/tbl1/records/batch_' + action
    );
    if (action === 'create')
      expect(url.searchParams.get('client_token')).toMatch(/^[0-9a-f-]{36}$/);
    else expect(url.search).toBe('');
    expect(await request.json()).toEqual(input.data);
  }
);

it('refuses duplicate record IDs, empty batches and unchecked write options', async () => {
  const f = fixture('bitable.records.batch_delete', { records: deletions });
  for (const data of [
    { records: [] },
    { records: ['rec1', 'rec1'] },
    { records: ['../other'] },
    { records: Array.from({ length: 501 }, (_, i) => 'rec' + i) },
    { records: ids, ignore_consistency_check: true }
  ])
    await expect(f.call({ path, data })).rejects.toThrow();
  const other = fixture('bitable.records.batch_update', { records });
  await expect(other.call({ path, data: { records: [records[0], records[0]] } })).rejects.toThrow();
  expect([...f.requests, ...other.requests]).toHaveLength(0);
});

it('leaves partial or unrelated deletion receipts unconfirmed without retry', async () => {
  for (const result of [
    [deletions[0]],
    [deletions[0], deletions[0]],
    [deletions[0], { record_id: 'rec2', deleted: false }],
    [deletions[0], { record_id: 'rec3', deleted: true }]
  ]) {
    const f = fixture('bitable.records.batch_delete', { records: result });
    await expect(f.call({ path, data: { records: ids } })).rejects.toMatchObject({
      code: 'connector_effect_unknown'
    });
    expect(f.requests).toHaveLength(1);
  }
});

it('preserves local checks and opt-outs across upstream renames and route changes', () => {
  const tool = catalogByName.get('bitable.records.batch_delete')!;
  const op = tool.operation!;
  const synced = buildCatalog(
    [
      { ...op, name: 'bitable.new_name', risk: 'write' },
      { ...op, path: '/open-apis/bitable/v1/other', risk: 'write' }
    ],
    {},
    bundledCatalog
  );
  expect(synced.byName.has('bitable.new_name')).toBe(false);
  expect(synced.byName.get(tool.name)).toEqual(tool);
});

const letter = {
  to: ['first@example.com', 'next@example.com'],
  cc: ['cc@example.com'],
  subject: '请查收今天的工作周报，以下为完整内容。'.repeat(3),
  text: '你好\n本周已完成。'
};
const profile = { primary_email_address: 'owner@example.com' };
const draft = 'mail.user_mailbox.draft.create';
it('builds a plain MIME draft in the current mailbox, using only the verified sender', async () => {
  const f = fixture(draft, { draft: { id: 'draft-1', message: { raw: 'private' } } }, profile);
  await expect(f.call({ data: letter }, 'catalog-write')).resolves.toMatchObject({
    structuredContent: { draft_id: 'draft-1', ...letter }
  });
  expect(f.requests.map((r) => [r.method, new URL(r.url).pathname])).toEqual([
    ['GET', '/open-apis/mail/v1/user_mailboxes/me/profile'],
    ['POST', '/open-apis/mail/v1/user_mailboxes/me/drafts']
  ]);
  const body = await f.requests[1]!.json();
  const [headers, text] = Buffer.from(body.raw, 'base64url').toString().split('\r\n\r\n');
  expect(headers).toContain('From: <owner@example.com>');
  expect(headers).toContain('To: <first@example.com>,\r\n <next@example.com>');
  expect(headers).toContain('Cc: <cc@example.com>');
  expect(headers).toContain('Content-Type: text/plain; charset=UTF-8');
  expect(
    [...headers!.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)]
      .map((m) => Buffer.from(m[1]!, 'base64').toString())
      .join('')
  ).toBe(letter.subject);
  expect(Buffer.from(text!, 'base64').toString()).toBe('你好\r\n本周已完成。');
});
it('rejects forged headers, duplicate recipients, arbitrary MIME, missing mailbox scopes and an unverified sender', async () => {
  const f = fixture(draft, {}, {});
  for (const forged of [
    { subject: 'a\r\nBcc: x@example.com' },
    { to: ['a@example.com\nBcc: x@example.com'] },
    { cc: ['FIRST@example.com'] },
    { from: 'other@example.com' },
    { raw: 'raw' },
    { attachments: [{ file: '/tmp/private' }] }
  ])
    await expect(f.call({ data: { ...letter, ...forged } }, 'catalog-write')).rejects.toThrow();
  await expect(
    f.call({ data: letter }, 'catalog-write', {
      grantedScopes: ['mail:user_mailbox.message:modify'],
      disabledModules: [],
      enabledOperations: []
    })
  ).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
  await expect(f.call({ data: letter }, 'catalog-write')).rejects.toMatchObject({
    code: 'feishu_mailbox_unavailable'
  });
  expect(f.requests.map((r) => r.method)).toEqual(['GET']);
});
const getDraft = 'mail.user_mailbox.draft.get';
const sendDraft = 'mail.user_mailbox.draft.send';
const draftPath = { user_mailbox_id: 'me', draft_id: 'draft-1' };
const encoded = (text: string) => Buffer.from(text).toString('base64url');
const email = (mail_address: string) => ({ mail_address });
const draftMessage = {
  head_from: email('owner@example.com'),
  to: [email('dev@example.com')],
  cc: [email('qa@example.com')],
  bcc: [email('owner@example.com')],
  subject: '发版通知',
  message_state: 3,
  body_plain_text: encoded('请参加发版复核'),
  attachments: [{ id: 'file-1', filename: '说明.txt' }]
};
function draftResponse(change = {}) {
  return { draft: { id: draftPath.draft_id, message: { ...draftMessage, ...change } } };
}
async function reviewDraft(change = {}, send_time?: string) {
  const f = fixture(getDraft, undefined, draftResponse(change));
  const result = (await f.call(
    { path: draftPath, ...(send_time ? { send_time } : {}) },
    'catalog-read'
  )) as {
    structuredContent: { review?: Record<string, unknown> };
  };
  expect(f.requests.map((r) => [r.method, r.url])).toEqual([
    ['GET', 'https://open.feishu.cn/open-apis/mail/v1/user_mailboxes/me/drafts/draft-1?format=full']
  ]);
  return result.structuredContent;
}

it('FS-T142 presents the full draft for review and never enables sending based on incomplete metadata', async () => {
  await expect(reviewDraft()).resolves.toMatchObject({
    draft: { id: draftPath.draft_id, message: { body_plain_text: '请参加发版复核' } },
    review: {
      from: 'owner@example.com',
      to: ['dev@example.com'],
      cc: ['qa@example.com'],
      bcc: ['owner@example.com'],
      subject: draftMessage.subject,
      attachments: ['说明.txt'],
      version: expect.stringMatching(/^[a-f0-9]{64}$/)
    }
  });
  for (const change of [
    { to: [] },
    { head_from: undefined },
    { attachments: [{ filename: '说明.txt' }] }
  ])
    expect((await reviewDraft(change)).review).toBeUndefined();
  const f = fixture(getDraft, undefined, draftResponse());
  const metadata = await f.call(
    { path: draftPath, params: { format: 'metadata' } },
    'catalog-read'
  );
  expect(metadata).not.toHaveProperty('structuredContent.review');
});

it('FS-T144 requires a confirmed review and separate live read permissions before contacting Feishu', async () => {
  const { review } = await reviewDraft();
  const args = { path: draftPath, confirmed: review };
  const f = fixture(sendDraft, { message_id: 'sent1' }, draftResponse());
  await expect(f.call({ path: draftPath })).rejects.toMatchObject({ code: 'feishu_invalid_input' });
  await expect(f.call(args, 'catalog-write')).rejects.toThrow();
  const grantedScopes = catalogByName.get(sendDraft)!.scopes[0]!;
  for (const override of [
    { grantedScopes: ['mail:user_mailbox.message:send'] },
    { grantedScopes: ['mail:user_mailbox.message:modify'] },
    { disabledModules: [catalogByName.get(getDraft)!.id] },
    { enabledOperations: ['discover', 'catalog-sensitive'] }
  ]) {
    await expect(
      f.call(args, 'catalog-sensitive', {
        grantedScopes,
        disabledModules: [],
        enabledOperations: [],
        ...override
      })
    ).rejects.toMatchObject({ code: 'feishu_mcp_not_available' });
  }
  expect(f.requests).toHaveLength(0);
});

it('FS-T144 stops after one read if the owner, recipients, content, attachment, invite or reviewed fields change', async () => {
  const invite = { body_calendar: encoded('BEGIN:VCALENDAR\r\nSUMMARY:发版复核\r\nEND:VCALENDAR') };
  const { review } = await reviewDraft(invite);
  for (const change of [
    { head_from: email('other@example.com') },
    { to: [email('other@example.com')] },
    { cc: [] },
    { bcc: [email('extra@example.com')] },
    { subject: '新主题' },
    { body_plain_text: encoded('新正文') },
    { body_html: encoded('<p>新正文</p>') },
    { attachments: [{ id: 'file-2', filename: '说明.txt' }] },
    { body_calendar: encoded('BEGIN:VCALENDAR\r\nSUMMARY:changed\r\nEND:VCALENDAR') }
  ]) {
    const f = fixture(sendDraft, {}, draftResponse({ ...invite, ...change }));
    await expect(f.call({ path: draftPath, confirmed: review })).rejects.toMatchObject({
      code: 'feishu_mail_draft_changed'
    });
    expect(f.requests.map((r) => r.method)).toEqual(['GET']);
  }
  const f = fixture(sendDraft, {}, draftResponse(invite));
  await expect(
    f.call({ path: draftPath, confirmed: { ...review, bcc: [] } })
  ).rejects.toMatchObject({ code: 'feishu_mail_draft_changed' });
  expect(f.requests.map((r) => r.method)).toEqual(['GET']);
});

it('FS-T144 sends an unchanged draft once, distinguishing acceptance, disabled sending and a missing receipt', async () => {
  const { review } = await reviewDraft();
  const args = { path: draftPath, confirmed: review };
  const f = fixture(sendDraft, { message_id: 'sent1' }, draftResponse());
  await expect(f.call(args)).resolves.toMatchObject({
    structuredContent: { message_id: 'sent1', status: 'accepted' }
  });
  const resource = 'https://open.feishu.cn/open-apis/mail/v1/user_mailboxes/me/drafts/draft-1';
  expect(f.requests.map((r) => [r.method, r.url])).toEqual([
    ['GET', resource + '?format=full'],
    ['POST', resource + '/send']
  ]);
  expect(await f.requests[1]!.text()).toBe('');
  await expect(
    fixture(sendDraft, { automation_send_disable: { reason: 'private' } }, draftResponse()).call(
      args
    )
  ).rejects.toMatchObject({ code: 'feishu_mail_send_disabled' });
  const missing = fixture(sendDraft, {}, draftResponse());
  await expect(missing.call(args)).rejects.toMatchObject({ code: 'connector_effect_unknown' });
  expect(missing.requests.map((r) => r.method)).toEqual(['GET', 'POST']);
});

it('FS-T144 binds the scheduled time to the review and never converts a late schedule to immediate delivery', async () => {
  const now = Math.floor(Date.now() / 1000);
  const send_time = String(now + 600);
  const { review } = await reviewDraft({}, send_time);
  const f = fixture(sendDraft, { message_id: 'scheduled1' }, draftResponse());
  for (const changed of [String(now + 1800), undefined, String(now + 10)])
    await expect(
      f.call({ path: draftPath, confirmed: { ...review, send_time: changed } })
    ).rejects.toThrow();
  const late = await reviewDraft({}, String(now + 10));
  await expect(f.call({ path: draftPath, confirmed: late.review })).rejects.toMatchObject({
    code: 'feishu_mail_schedule_invalid'
  });
  expect(f.requests.every((r) => r.method === 'GET')).toBe(true);
  await expect(f.call({ path: draftPath, confirmed: review })).resolves.toMatchObject({
    structuredContent: { message_id: 'scheduled1', status: 'scheduled', send_time }
  });
  expect(await f.requests.at(-1)!.json()).toEqual({ send_time });
});

const post = 'im.messages.send_post';
const params = { receive_id_type: 'chat_id' };
const mention = { tag: 'at', user_id: 'ou_member1' };
const text = { tag: 'text', text: '请确认本周安排', style: ['bold'] };
const message = { receive_id: 'oc_project', title: '计划', content: [[mention, text]] };
it('sends a structured post with a real member mention and a host-controlled deduplication key', async () => {
  const f = fixture(post, { message_id: 'om_new', chat_id: 'oc_project', msg_type: 'post' });
  await expect(f.call({ params, data: message }, 'catalog-write')).rejects.toThrow();
  await expect(f.call({ params, data: message })).resolves.toMatchObject({
    structuredContent: { message_id: 'om_new' }
  });
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]!.url).toBe(
    'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id'
  );
  const data = await f.requests[0]!.json();
  expect(data).toEqual({
    receive_id: 'oc_project',
    msg_type: 'post',
    content: expect.any(String),
    uuid: expect.stringMatching(/^[0-9a-f-]{36}$/)
  });
  expect(JSON.parse(data.content)).toEqual({
    zh_cn: { title: message.title, content: message.content }
  });
});
it('rejects mass mentions, raw tags, custom URLs and oversized messages before dispatch', async () => {
  const f = fixture(post, {});
  for (const element of [
    { tag: 'at', user_id: 'all' },
    { tag: 'text', text: '<at user_id="all">所有人</at>' },
    { tag: 'a', href: 'https://untrusted.invalid' },
    { tag: 'text', text: '密'.repeat(15000) }
  ])
    await expect(
      f.call({ params, data: { ...message, content: [[element, text]] } })
    ).rejects.toThrow();
  await expect(
    f.call({ params: { receive_id_type: 'open_id' }, data: { ...message, receive_id: 'ou_user' } })
  ).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
});

function okrContent(text: string) {
  return {
    blocks: [
      {
        block_element_type: 'paragraph',
        paragraph: { elements: [{ paragraph_element_type: 'textRun', text_run: { text } }] }
      }
    ]
  };
}

const objective = { objective_id: '7342342398472398473' };
const keyResult = { key_result_id: '7342342398472398474' };
const cycle = { cycle_id: '7342342398472398472' };
it.each([
  [
    'FS-T196',
    'okr.cycle.objectives.create',
    cycle,
    '提升交付质量',
    objective,
    'cycles/' + cycle.cycle_id + '/objectives'
  ],
  [
    'FS-T209',
    'okr.objective.key_results.create',
    objective,
    '缺陷率低于 1%',
    keyResult,
    'objectives/' + objective.objective_id + '/key_results'
  ]
] as const)(
  '%s creates a named OKR entry under the selected parent and checks its ID',
  async (_, name, path, title, receipt, endpoint) => {
    const args = { path, data: { title, apply_to_draft: true } };
    const f = fixture(name, receipt);
    await expect(f.discover()).resolves.toMatchObject({
      risk: 'write',
      inputSchema: { properties: { data: { required: ['title'] } } }
    });
    for (const data of [{}, { title: '  ' }, { title, content: {} }]) {
      await expect(f.call({ path, data }, 'catalog-write')).rejects.toMatchObject({
        code: 'feishu_invalid_input'
      });
    }
    await expect(
      f.call(args, 'catalog-write', {
        grantedScopes: ['okr:okr.content:readonly'],
        enabledOperations: [],
        disabledModules: []
      })
    ).rejects.toMatchObject({ code: 'feishu_mcp_not_available' });
    expect(f.requests).toHaveLength(0);
    const created = (await f.call(args, 'catalog-write')) as { structuredContent: typeof receipt };
    expect(created.structuredContent).toEqual(receipt);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]!.method).toBe('POST');
    expect(f.requests[0]!.url).toBe('https://open.feishu.cn/open-apis/okr/v2/' + endpoint);
    expect(await f.requests[0]!.json()).toEqual({
      content: okrContent(title),
      apply_to_draft: true
    });
    await expect(fixture(name, {}).call(args, 'catalog-write')).rejects.toMatchObject({
      code: 'connector_effect_unknown'
    });
    const [kind, id]: [string, string] =
      'objective_id' in receipt
        ? ['objective', receipt.objective_id]
        : ['key_result', receipt.key_result_id];
    const entity = {
      id,
      ...path,
      content: okrContent(title),
      is_draft: true,
      owner: { owner_type: 'user', user_id: 'ou_owner' }
    };
    const lookup = fixture('okr.' + kind + 's.get', undefined, { [kind]: entity });
    const read = { path: created.structuredContent, params: { prefer_draft: true } };
    await expect(
      lookup.call(read, 'catalog-read', {
        grantedScopes: ['okr:okr.content:writeonly'],
        enabledOperations: [],
        disabledModules: []
      })
    ).rejects.toMatchObject({ code: 'feishu_mcp_not_available' });
    await expect(lookup.call(read, 'catalog-read')).resolves.toMatchObject({
      structuredContent: { [kind]: entity }
    });
    expect(lookup.requests.map((r) => [r.method, r.url])).toEqual([
      ['GET', 'https://open.feishu.cn/open-apis/okr/v2/' + kind + 's/' + id + '?prefer_draft=true']
    ]);
  }
);

it.each([
  [
    'FS-T205',
    'okr.key_results.patch',
    keyResult,
    '平均修复时间',
    'key_result',
    keyResult.key_result_id,
    objective
  ],
  [
    'FS-T215',
    'okr.objectives.patch',
    objective,
    '稳定交付',
    'objective',
    objective.objective_id,
    cycle
  ]
] as const)(
  '%s renames only the selected OKR entry and checks the returned title and parent',
  async (_, name, path, title, kind, id, parent) => {
    const args = { path, data: { title } };
    const entry = { id, ...parent, content: okrContent(title) };
    const receipt = { [kind]: entry };
    const f = fixture(name, receipt);
    await expect(f.call(args, 'catalog-write')).resolves.toMatchObject({
      structuredContent: receipt
    });
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]!.method).toBe('PATCH');
    expect(f.requests[0]!.url).toBe('https://open.feishu.cn/open-apis/okr/v2/' + kind + 's/' + id);
    expect(await f.requests[0]!.json()).toEqual({ content: okrContent(title) });
    for (const mismatch of [{ id: '1' }, { content: okrContent('原目标') }, { is_draft: true }]) {
      const invalid = fixture(name, { [kind]: { ...entry, ...mismatch } });
      await expect(invalid.call(args, 'catalog-write')).rejects.toMatchObject({
        code: 'connector_effect_unknown'
      });
      expect(invalid.requests).toHaveLength(1);
    }
  }
);

it('preserves a score-only patch and refuses to patch a draft without a change', async () => {
  const f = fixture('okr.objectives.patch', {
    objective: { id: objective.objective_id, ...cycle, score: 0.3 }
  });
  await expect(
    f.call({ path: objective, data: { apply_to_draft: true } }, 'catalog-write')
  ).rejects.toThrow();
  await f.call({ path: objective, data: { score: 0.3 } }, 'catalog-write');
  expect(f.requests).toHaveLength(1);
  expect(await f.requests[0]!.json()).toEqual({ score: 0.3 });
});

it('FS-T204 FS-T212 refuses an unrelated OKR entry or a draft in a published-only lookup', async () => {
  const owner = { owner_type: 'user' };
  for (const [name, path, response] of [
    ['okr.key_results.get', keyResult, { key_result: { id: '1', owner, ...objective } }],
    [
      'okr.objectives.get',
      objective,
      { objective: { id: objective.objective_id, ...cycle, owner, is_draft: true } }
    ]
  ] as const) {
    await expect(
      fixture(name, undefined, response).call({ path }, 'catalog-read')
    ).rejects.toMatchObject({
      code: 'feishu_response_invalid'
    });
  }
});

const revert = 'slides.xml_presentation.history.revert';
const presentation = { xml_presentation_id: 'slides_1' };
const version = { history_version_id: '1777013770000' };
const task = { task_id: 'task_1' };
it('FS-T228 binds an authorized rollback to its version and reports running without claiming completion', async () => {
  const args = { path: presentation, data: version };
  const receipt = { ...task, ...version, status: 'running', poll_after_ms: 10000 };
  const f = fixture(revert, receipt);
  await expect(f.call(args, 'catalog-write')).rejects.toMatchObject({
    code: 'feishu_mcp_not_available'
  });
  expect(f.requests).toHaveLength(0);
  await expect(f.call(args)).resolves.toMatchObject({
    structuredContent: { ...receipt, completed: false }
  });
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]!.method).toBe('POST');
  expect(await f.requests[0]!.json()).toEqual(version);
  for (const data of [
    null,
    { ...receipt, task_id: '' },
    { ...receipt, history_version_id: 'wrong' }
  ]) {
    await expect(fixture(revert, data).call(args)).rejects.toMatchObject({
      code: 'connector_effect_unknown'
    });
  }
});

it.each(['running', 'partial_failed', 'failed', 'done'])(
  'FS-T229 checks %s on the original task without another write',
  async (status) => {
    const receipt = {
      ...version,
      status,
      ...(status === 'partial_failed' ? { failed_block_tokens: ['block1'] } : {})
    };
    const f = fixture(revert + '_status', undefined, receipt);
    const args = { path: presentation, params: task };
    await expect(f.call(args, 'catalog-read')).resolves.toMatchObject({
      structuredContent: { ...receipt, ...task, completed: status === 'done' }
    });
    expect(f.requests.map((r) => [r.method, r.url])).toEqual([
      [
        'GET',
        'https://open.feishu.cn/open-apis/slides_ai/v1/xml_presentations/slides_1/history/revert_status?task_id=task_1'
      ]
    ]);
  }
);

it('FS-T229 rejects a conflicting task or a completed status with failed blocks', async () => {
  for (const invalid of [{ task_id: 'other' }, { failed_block_tokens: ['block1'] }]) {
    const f = fixture(revert + '_status', undefined, { ...version, status: 'done', ...invalid });
    await expect(
      f.call({ path: presentation, params: task }, 'catalog-read')
    ).rejects.toMatchObject({
      code: 'feishu_response_invalid'
    });
  }
});
