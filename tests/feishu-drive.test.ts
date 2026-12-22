import { describe, expect, it, vi } from 'vitest';
import { type ConnectorExec } from '@keeco/connections';
import { createFeishuDriveConnector } from '../packages/plugins/src/modules/feishu/provider/drive.js';

const folderToken = 'fld123';
const file = (token: string, name: string, type: string) => ({
  token,
  name,
  type,
  parent_token: folderToken
});
const connector = createFeishuDriveConnector();

function fixture(reply: (req: Request) => unknown | Promise<unknown>) {
  const send = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await reply(new Request(input, init));
    return response instanceof Response ? response : Response.json({ code: 0, data: response });
  });
  const exec: ConnectorExec = {
    authority: { runId: 'run', callId: 'call', idempotencyKey: 'run:call' },
    signal: AbortSignal.timeout(5000),
    fetch: Object.assign(send, { boundOrigins: ['https://open.feishu.cn'] }),
    markEffectStarted: () => {
      throw Error('The gateway marks effects at send time');
    }
  };
  return { send, invoke: (id: string, input: unknown) => connector.invoke(id, input, exec) };
}

describe('Feishu Drive folder browsing through the user connection', () => {
  it('lists a folder by bare token and follows the page cursor', async () => {
    const f = fixture((req) => {
      const url = new URL(req.url);
      expect(req.method).toBe('GET');
      expect(url.pathname).toBe('/open-apis/drive/v1/files');
      expect(url.searchParams.get('folder_token')).toBe(folderToken);
      expect(url.searchParams.get('page_size')).toBe('200');
      expect(url.searchParams.get('user_id_type')).toBe('open_id');
      return url.searchParams.get('page_token')
        ? {
            files: [file('doc456', 'Plan', 'docx')],
            has_more: false
          }
        : {
            files: [file('fld789', 'Archive', 'folder')],
            has_more: true,
            next_page_token: 'a+b/='
          };
    });
    await expect(f.invoke('list-files', { folderToken })).resolves.toEqual({
      folderToken,
      files: [file('fld789', 'Archive', 'folder'), file('doc456', 'Plan', 'docx')]
    });
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it('accepts a Drive folder link and resolves it to the folder token', async () => {
    const f = fixture((req) => {
      const url = new URL(req.url);
      expect(url.searchParams.get('folder_token')).toBe(folderToken);
      return { files: [file('doc456', 'Plan', 'docx')], has_more: false };
    });
    await expect(
      f.invoke('list-files', {
        folderToken: 'https://team.feishu.cn/drive/folder/fld123?from=share'
      })
    ).resolves.toEqual({
      folderToken,
      files: [file('doc456', 'Plan', 'docx')]
    });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('lists the root folder when folderToken is omitted', async () => {
    const f = fixture((req) => {
      expect(new URL(req.url).searchParams.has('folder_token')).toBe(false);
      return { files: [file('fld123', 'Reports', 'folder')], has_more: false };
    });
    await expect(f.invoke('list-files', {})).resolves.toEqual({
      folderToken: null,
      files: [file('fld123', 'Reports', 'folder')]
    });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it.each(['0', 'root', 'ROOT'])('treats %s as the root folder', async (alias) => {
    const f = fixture((req) => {
      expect(new URL(req.url).searchParams.has('folder_token')).toBe(false);
      return { files: [], has_more: false };
    });
    await expect(f.invoke('list-files', { folderToken: alias })).resolves.toEqual({
      folderToken: null,
      files: []
    });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('refuses an invalid folder reference before calling Feishu', async () => {
    const f = fixture(() => {
      throw Error('Unexpected endpoint');
    });
    await expect(
      f.invoke('list-files', { folderToken: 'https://example.com/drive/folder/fld123' })
    ).rejects.toMatchObject({ code: 'feishu_invalid_input' });
    expect(f.send).not.toHaveBeenCalled();
  });

  it('maps a folder-not-found business code', async () => {
    const f = fixture(() => Response.json({ code: 981003, msg: 'not found' }));
    await expect(f.invoke('list-files', { folderToken })).rejects.toMatchObject({
      code: 'feishu_folder_not_found'
    });
  });

  it('maps a missing-scope business code', async () => {
    const f = fixture(() =>
      Response.json({ code: 99991679, msg: 'user did not grant the scope' }, { status: 403 })
    );
    await expect(f.invoke('list-files', { folderToken })).rejects.toMatchObject({
      code: 'feishu_scope_missing'
    });
  });

  it('maps a target permission denial separately from a missing scope', async () => {
    const f = fixture(() => Response.json({ code: 981004, msg: 'forbidden' }));
    await expect(f.invoke('list-files', { folderToken })).rejects.toMatchObject({
      code: 'feishu_permission_denied'
    });
  });

  it('maps a rate-limit code', async () => {
    const f = fixture(() => Response.json({ code: 99991400, msg: 'rate limited' }));
    await expect(f.invoke('list-files', { folderToken })).rejects.toMatchObject({
      code: 'feishu_rate_limited'
    });
  });

  it('keeps the provider message for an unknown business code', async () => {
    const f = fixture(() => Response.json({ code: 123456, msg: 'boom' }));
    await expect(f.invoke('list-files', { folderToken })).rejects.toMatchObject({
      code: 'feishu_request_failed',
      message: '飞书读取失败：boom'
    });
  });

  it('advertises an optional folder token or link and does not require a narrow scope only', () => {
    const operation = connector.operations.find((entry) => entry.id === 'list-files');
    expect(operation?.inputSchema).toMatchObject({
      type: 'object',
      properties: { folderToken: { type: 'string' } }
    });
    expect(operation?.inputSchema).not.toHaveProperty('required');
    expect(operation?.requiredScopes).toEqual([]);
    expect(operation?.requiredScopeAlternatives).toEqual([
      ['space:document:retrieve'],
      ['drive:drive:readonly'],
      ['drive:drive']
    ]);
  });
});

describe('Feishu document discovery', () => {
  const hit = { docs_token: 'doccnA', docs_type: 'docx', title: '发布说明', owner_id: 'private' };
  it('uses only the selected metadata filters and does not fetch contents or expose owner IDs', async () => {
    const f = fixture(async (req) => {
      expect(req.url).toBe('https://open.feishu.cn/open-apis/suite/docs-api/search/object');
      expect(req.method).toBe('POST');
      expect(await req.json()).toEqual({
        search_key: '发布',
        docs_types: ['doc', 'sheet'],
        count: 20,
        offset: 0
      });
      return { docs_entities: [hit], total: 2, has_more: true };
    });
    expect(
      await f.invoke('search-documents', { query: ' 发布 ', types: ['doc', 'sheet'] })
    ).toEqual({
      files: [{ title: '发布说明', type: 'docx', token: 'doccnA' }],
      total: 2,
      nextOffset: 1
    });
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(connector.operations.find((op) => op.id === 'search-documents')).toMatchObject({
      credentialIdentities: ['user'],
      requiredScopeAlternatives: [['search:docs:read'], ['drive:drive:readonly'], ['drive:drive']]
    });
  });
  it('stops at the provider offset limit and distinguishes truncation from no matches', async () => {
    const f = fixture(async (req) => {
      const { offset, count } = await req.json();
      expect(offset + count).toBeLessThan(200);
      return offset
        ? { docs_entities: [hit], total: 243, has_more: true }
        : { total: 0, has_more: false };
    });
    await expect(
      f.invoke('search-documents', { query: '项目', offset: 198 })
    ).resolves.toMatchObject({ truncated: true });
    await expect(f.invoke('search-documents', { query: '不存在' })).resolves.toEqual({
      files: [],
      total: 0
    });
    await expect(f.invoke('search-documents', { query: ' ' })).rejects.toMatchObject({
      code: 'feishu_invalid_input'
    });
    await expect(
      f.invoke('search-documents', { query: '项目', offset: 199 })
    ).rejects.toMatchObject({ code: 'feishu_invalid_input' });
    expect(f.send).toHaveBeenCalledTimes(2);
  });
  it('refuses a non-advancing page or malformed references', async () => {
    for (const docs_entities of [[], [{ ...hit, docs_token: '../other' }]]) {
      const f = fixture(() => ({ docs_entities, total: 2, has_more: true }));
      await expect(f.invoke('search-documents', { query: '项目' })).rejects.toMatchObject({
        code: 'feishu_response_invalid'
      });
    }
  });
});
