import { z } from 'zod';
import type { FeishuMobileRead } from './mobile-reads.js';

type Request = Parameters<FeishuMobileRead['read']>[1];

function officeRead<S extends z.ZodObject>(
  id: string,
  group: string,
  title: string,
  scope: string,
  description: string,
  schema: S,
  read: (input: z.infer<S>, request: Request) => Promise<Record<string, unknown>>
): FeishuMobileRead {
  return {
    id,
    group,
    title,
    scopes: [scope],
    description,
    schema,
    async read(raw, request) {
      const input = schema.safeParse(raw);
      if (!input.success) throw Error('feishu_invalid_input');
      try {
        return await read(input.data, async (path, body) => {
          const response = await request(path, body);
          if (response.code !== 0) throw Error('feishu_response_invalid');
          return z.record(z.string(), z.unknown()).parse(response.data);
        });
      } catch (error) {
        // A Zod issue can include the received value. Keep provider data inside this boundary.
        if (!(error instanceof z.ZodError)) throw error;
      }
      throw Error('feishu_response_invalid');
    }
  };
}

const token = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const minuteId = token.length(24);
const cursor = z.string().max(4096).regex(/\S/);
const offset = z
  .int()
  .min(0)
  .max(2_097_152)
  .optional()
  .describe('首次省略，续读时传回上次的 nextOffset。');
const paging = {
  pageToken: cursor.optional().describe('首次省略，翻页时传回同一查询的 nextPageToken。'),
  pageSize: z.int().min(1).max(20).optional()
};
type Page = z.infer<typeof pageInput>;
const pageInput = z.strictObject(paging);

function pageQuery({ pageSize, pageToken }: Page, extra: Record<string, string> = {}) {
  return new URLSearchParams({
    ...extra,
    page_size: String(pageSize ?? 20),
    ...(pageToken ? { page_token: pageToken } : {})
  }).toString();
}

function page<T>(raw: Record<string, unknown>, item: z.ZodType<T>, input: Page, key = 'items') {
  const items = z
    .array(item)
    .max(input.pageSize ?? 20)
    .parse(raw[key]);
  if (!z.boolean().parse(raw.has_more)) return { items, nextPageToken: null };
  const nextPageToken = cursor.parse(key === 'files' ? raw.next_page_token : raw.page_token);
  if (nextPageToken === input.pageToken) throw Error('feishu_response_invalid');
  return { items, nextPageToken };
}

// Only extract the object ID. Share codes and other URL parameters must never reach the API.
function reference(kind: string, id = token) {
  const pattern = new RegExp(
    '^https://(?:[a-z0-9-]+\\.)*(?:feishu\\.cn|larkoffice\\.com|larksuite\\.com)/' +
      kind +
      '/([A-Za-z0-9_-]{1,100})/?(?:[?#][^\\s]*)?$',
    'i'
  );
  return z
    .string()
    .max(4096)
    .refine((value) => id.safeParse(pattern.exec(value)?.[1] ?? value).success)
    .transform((value) => pattern.exec(value)?.[1] ?? value)
    .describe('飞书 /' + kind + '/ 链接或资源 ID。');
}

function chunk(text: string, start = 0) {
  if (start > text.length || /[\uDC00-\uDFFF]/.test(text.charAt(start)))
    throw Error('feishu_invalid_input');
  let end = Math.min(start + 6000, text.length);
  if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end--;
  return { content: text.slice(start, end), nextOffset: end < text.length ? end : null };
}

function take<T>(items: T[], start = 0) {
  if (start > items.length) throw Error('feishu_invalid_input');
  const end = start + 20;
  return { items: items.slice(start, end), nextOffset: end < items.length ? end : null };
}

const label = z
  .string()
  .transform((value) =>
    value.length > 300 ? value.slice(0, 298).replace(/[\uD800-\uDBFF]$/, '') + '…' : value
  );
const documentId = reference('docx');
const wikiLink = reference('wiki');
const wikiNode = z.object({
  space_id: token,
  node_token: token,
  obj_type: token,
  obj_token: token,
  title: label,
  has_child: z.boolean(),
  parent_node_token: token.or(z.literal('')).optional()
});

const block = z
  .object({
    block_id: token,
    block_type: z.int(),
    text: z
      .object({
        elements: z.array(
          z.object({
            text_run: z.object({ content: z.string() }).optional()
          })
        )
      })
      .optional(),
    board: z.object({ token }).optional()
  })
  .transform((value) => {
    const text = value.text?.elements.map((element) => element.text_run?.content ?? '…').join('');
    return {
      blockId: value.block_id,
      blockType: value.block_type,
      ...(text !== undefined ? { text: label.parse(text) } : {}),
      ...(value.board ? { boardToken: value.board.token } : {})
    };
  });

const spreadsheetToken = reference('sheets');
const rangePattern = /^[A-Za-z0-9_-]+!([A-Z]{1,3})([1-9]\d{0,6}):([A-Z]{1,3})([1-9]\d{0,6})$/;
function column(letters: string) {
  let index = 0;
  for (const letter of letters) index = index * 26 + letter.charCodeAt(0) - 64;
  return index;
}
function dimensions(range: string) {
  const match = rangePattern.exec(range);
  if (!match) return null;
  const rows = Number(match[4]) - Number(match[2]) + 1;
  const cols = column(match[3]!) - column(match[1]!) + 1;
  return rows > 0 && cols > 0 && rows * cols <= 100 ? { rows, cols } : null;
}
const range = z
  .string()
  .max(100)
  .regex(rangePattern)
  .refine((value) => !!dimensions(value))
  .describe('工作表 ID 和 A1 范围，如 a12bc!A1:F4，最多 100 个单元格。');
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const appToken = reference('base');
const tableId = token.max(50).describe('来自数据表列表的 table_id。');
const userIdType = { user_id_type: 'open_id' };

// Only project display values from a cell. Attachments and user objects can include signed URLs.
const cellValue = scalar
  .or(z.object({ text: z.string() }).transform((value) => value.text))
  .or(z.object({ name: z.string() }).transform((value) => value.name));
const cell = cellValue.or(z.array(cellValue).max(20));
const record = z.object({
  record_id: token,
  fields: z.record(z.string(), z.unknown())
});
function projectRecord({ record_id, fields }: z.infer<typeof record>, names?: string[]) {
  const entries = Object.entries(fields).filter(([name]) => !names || names.includes(name));
  const omitted: string[] = [];
  const display = Object.fromEntries(
    entries.slice(0, 20).flatMap(([name, value]) => {
      const result = cell.safeParse(value);
      if (result.success && JSON.stringify(result.data).length <= 1000)
        return [[name, result.data]];
      omitted.push(name);
      return [];
    })
  );
  return { record_id, fields: display, omitted, truncated: entries.length > 20 };
}

const meetingNo = z.string().regex(/^\d{9}$/);
const meetingId = z
  .string()
  .regex(/^[1-9]\d{0,19}$/)
  .describe('会议实例 ID，与 9 位会议号不同。');
const seconds = z
  .string()
  .regex(/^\d{10}$/)
  .describe('Unix 秒级时间戳。');
const milliseconds = z.string().regex(/^\d{1,15}$/);
const minuteToken = reference('minutes', minuteId);
const meeting = z.object({
  id: meetingId,
  meeting_no: meetingNo,
  topic: label.optional(),
  note_id: meetingId.optional()
});
const todo = z
  .object({ content: z.string() })
  .or(z.object({ text: z.string() }))
  .transform((item) => label.parse('content' in item ? item.content : item.text));
const instant = z.iso.datetime({ offset: true }).describe('包含时区的 ISO 8601 时间。');
const search = z
  .strictObject({
    query: z.string().trim().min(1).max(50).optional(),
    startTime: instant.optional(),
    endTime: instant.optional(),
    ...paging
  })
  .refine(({ query, startTime, endTime }) =>
    startTime || endTime
      ? !!startTime && !!endTime && Date.parse(startTime) < Date.parse(endTime)
      : !!query
  );
const searchHit = z.object({
  display_info: label.optional(),
  meta_data: z.object({ description: label.optional() }).optional()
});

export const mobileOfficeReads: readonly FeishuMobileRead[] = [
  officeRead(
    'feishu-workspace.read-document',
    'docs',
    '读取文档正文',
    'docx:document:readonly',
    '读取个人账号可见的飞书新版文档正文。/wiki/ 链接先解析节点，取 docx 类型的 obj_token。按 nextOffset 续读。',
    z.strictObject({ documentId, offset }),
    async ({ documentId, offset }, get) => {
      const data = await get('docx/v1/documents/' + documentId + '/raw_content');
      return { documentId, ...chunk(z.string().parse(data.content), offset) };
    }
  ),
  officeRead(
    'feishu-workspace.list-document-blocks',
    'docs',
    '查看文档段落',
    'docx:document:readonly',
    '分页查飞书文档块的 ID、类型、普通段落文本预览和画板引用。完整正文用读取文档正文。',
    z.strictObject({ documentId, ...paging }),
    async ({ documentId, ...input }, get) => {
      const data = await get('docx/v1/documents/' + documentId + '/blocks?' + pageQuery(input));
      const { items, nextPageToken } = page(data, block, input);
      return { documentId, blocks: items, nextPageToken };
    }
  ),
  officeRead(
    'feishu-workspace.get-wiki-node',
    'wiki',
    '解析知识库链接',
    'wiki:node:read',
    '将飞书 /wiki/ 链接解析为标题、obj_type 和 obj_token。正文或表格需另行授权读取。',
    z.strictObject({ nodeToken: wikiLink }),
    async ({ nodeToken }, get) => {
      const data = await get('wiki/v2/spaces/get_node?token=' + nodeToken);
      return wikiNode.extend({ node_token: z.literal(nodeToken) }).parse(data.node);
    }
  ),
  officeRead(
    'feishu-workspace.list-wiki-spaces',
    'wiki',
    '列出知识空间',
    'wiki:space:retrieve',
    '分页查看当前账号可见的飞书知识空间，使用 space_id 浏览目录。',
    pageInput,
    async (input, get) =>
      page(
        await get('wiki/v2/spaces?' + pageQuery(input)),
        z.object({ space_id: token, name: label }),
        input
      )
  ),
  officeRead(
    'feishu-workspace.list-wiki-nodes',
    'wiki',
    '浏览知识库目录',
    'wiki:node:retrieve',
    '分页列出飞书知识空间下的子节点。省略 parentNodeToken 时从空间根目录开始。',
    z.strictObject({ spaceId: token, parentNodeToken: wikiLink.optional(), ...paging }),
    async ({ spaceId, parentNodeToken, ...input }, get) => {
      const query = pageQuery(input, parentNodeToken ? { parent_node_token: parentNodeToken } : {});
      const data = await get('wiki/v2/spaces/' + spaceId + '/nodes?' + query);
      return {
        spaceId,
        ...page(
          data,
          wikiNode.extend({
            space_id: z.literal(spaceId),
            parent_node_token: z.literal(parentNodeToken ?? '').optional()
          }),
          input
        )
      };
    }
  ),
  officeRead(
    'feishu-drive.list-files',
    'drive',
    '浏览云盘文件夹',
    'space:document:retrieve',
    '分页列出飞书云盘文件夹中的文件名、类型和 token。省略 folderToken 浏览个人根目录。',
    z.strictObject({ folderToken: reference('drive/folder').optional(), ...paging }),
    async ({ folderToken, ...input }, get) => {
      const query = pageQuery(input, {
        ...userIdType,
        ...(folderToken ? { folder_token: folderToken } : {})
      });
      const data = await get('drive/v1/files?' + query);
      const file = z.object({
        token,
        name: label,
        type: token,
        parent_token: (folderToken ? z.literal(folderToken) : token.or(z.literal(''))).optional(),
        modified_time: seconds.optional(),
        shortcut_info: z.object({ target_type: token, target_token: token }).optional()
      });
      const { items, nextPageToken } = page(data, file, input, 'files');
      return { folderToken: folderToken ?? null, files: items, nextPageToken };
    }
  ),
  officeRead(
    'feishu-drive.search-documents',
    'drive',
    '搜索云文档',
    'search:docs:read',
    '按关键词查找有权访问的飞书资料，仅返回标题、类型与 token。同名时先确认具体文件，正文需另行读取。用 nextOffset 翻页。',
    z.strictObject({
      query: z.string().trim().min(1).max(200),
      types: z
        .array(z.enum(['doc', 'sheet', 'bitable', 'slides', 'mindnote', 'file']))
        .min(1)
        .max(6)
        .optional(),
      offset: z.int().min(0).max(198).optional()
    }),
    async ({ query, types, offset = 0 }, request) => {
      const count = Math.min(20, 199 - offset);
      const data = await request('suite/docs-api/search/object', {
        search_key: query,
        count,
        offset,
        ...(types ? { docs_types: Array.from(new Set(types)) } : {})
      });
      const {
        docs_entities = [],
        total,
        has_more
      } = z
        .object({
          docs_entities: z
            .array(z.object({ docs_token: token, docs_type: token, title: label }))
            .max(count)
            .optional(),
          total: z.int().nonnegative(),
          has_more: z.boolean()
        })
        .parse(data);
      if (!docs_entities.length && (has_more || offset < total))
        throw Error('feishu_response_invalid');
      const next = offset + docs_entities.length;
      return {
        files: docs_entities.map(({ docs_token, docs_type, title }) => ({
          token: docs_token,
          type: docs_type,
          title
        })),
        total,
        nextOffset: has_more && next < 199 ? next : null,
        truncated: has_more && next >= 199
      };
    }
  ),
  officeRead(
    'feishu-sheets.list-sheets',
    'sheets',
    '列出工作表',
    'sheets:spreadsheet:readonly',
    '查看飞书电子表格的工作表名称与 sheet_id，用于后续按范围读单元格。按 nextOffset 续读。',
    z.strictObject({ spreadsheetToken, offset }),
    async ({ spreadsheetToken, offset }, get) => {
      const data = await get(
        'sheets/v3/spreadsheets/' + spreadsheetToken + '/sheets/query?user_id_type=open_id'
      );
      const sheets = z
        .array(
          z.object({
            sheet_id: token,
            title: label,
            hidden: z.boolean().optional(),
            index: z.int().optional()
          })
        )
        .parse(data.sheets);
      const { items, nextOffset } = take(sheets, offset);
      return { spreadsheetToken, sheets: items, nextOffset };
    }
  ),
  officeRead(
    'feishu-sheets.read-sheet-range',
    'sheets',
    '读取表格范围',
    'sheets:spreadsheet:readonly',
    '按工作表 ID 和 A1 范围读取飞书电子表格显示值，单次最多 100 格。范围太大请拆分。',
    z.strictObject({ spreadsheetToken, range }),
    async ({ spreadsheetToken, range }, get) => {
      const { rows, cols } = dimensions(range)!;
      const data = await get(
        'sheets/v2/spreadsheets/' +
          spreadsheetToken +
          '/values/' +
          encodeURIComponent(range) +
          '?valueRenderOption=ToString&dateTimeRenderOption=FormattedString&user_id_type=open_id'
      );
      const result = z
        .object({
          spreadsheetToken: z.literal(spreadsheetToken),
          revision: z.int().nonnegative(),
          valueRange: z.object({
            range: z.literal(range),
            majorDimension: z.literal('ROWS'),
            values: z.array(z.array(scalar).max(cols)).max(rows).optional()
          })
        })
        .parse(data);
      if (JSON.stringify(result).length > 12000) throw Error('feishu_page_limit');
      return result;
    }
  ),
  officeRead(
    'feishu-base.table-list',
    'base',
    '列出数据表',
    'base:table:read',
    '分页查看飞书多维表格中的数据表名称和 table_id。',
    z.strictObject({ appToken, ...paging }),
    async ({ appToken, ...input }, get) => {
      const data = await get(
        'bitable/v1/apps/' + appToken + '/tables?' + pageQuery(input, userIdType)
      );
      const { items, nextPageToken } = page(
        data,
        z.object({ table_id: token.max(50), name: label, revision: z.int().optional() }),
        input
      );
      return { appToken, tables: items, nextPageToken };
    }
  ),
  officeRead(
    'feishu-base.field-list',
    'base',
    '列出字段',
    'base:field:read',
    '按 table_id 分页查看飞书多维表格的字段名、字段类型和主字段标记。',
    z.strictObject({ appToken, tableId, ...paging }),
    async ({ appToken, tableId, ...input }, get) => {
      const data = await get(
        'bitable/v1/apps/' +
          appToken +
          '/tables/' +
          tableId +
          '/fields?' +
          pageQuery(input, userIdType)
      );
      const { items, nextPageToken } = page(
        data,
        z.object({
          field_id: token,
          field_name: label,
          type: z.int(),
          ui_type: token.optional(),
          is_primary: z.boolean().optional()
        }),
        input
      );
      return { appToken, tableId, fields: items, nextPageToken };
    }
  ),
  officeRead(
    'feishu-base.read-base-records',
    'base',
    '读取多维表格记录',
    'base:record:retrieve',
    '分页读取飞书多维表格的记录显示值，传入指定的 viewId 和所需字段名 fieldNames。每条最多 20 个字段，omitted 标识无法显示的字段。',
    z.strictObject({
      appToken: z
        .string()
        .max(4096)
        .refine((value) => appToken.safeParse(value).success)
        .describe('多维表格 app_token 或 /base/ 链接。有视图参数时保留完整链接。'),
      tableId,
      viewId: token.optional(),
      fieldNames: z.array(z.string().max(200).regex(/\S/)).min(1).max(20).optional(),
      pageToken: paging.pageToken,
      pageSize: z.int().min(1).max(10).optional()
    }),
    async ({ appToken: ref, tableId, viewId, fieldNames, pageToken, pageSize = 10 }, request) => {
      const baseId = appToken.parse(ref);
      const link = ref === baseId ? undefined : new URL(ref).searchParams;
      const table = link?.get('table');
      const view = link?.get('view');
      if (
        (table != null && table !== tableId) ||
        (view != null && (!token.safeParse(view).success || (viewId && viewId !== view)))
      )
        throw Error('feishu_invalid_input');
      const selected = viewId ?? view;
      const input = { pageToken, pageSize };
      const data = await request(
        'bitable/v1/apps/' +
          baseId +
          '/tables/' +
          tableId +
          '/records/search?' +
          pageQuery(input, userIdType),
        {
          ...(selected ? { view_id: selected } : {}),
          ...(fieldNames ? { field_names: fieldNames } : {})
        }
      );
      const { items, nextPageToken } = page(data, record, input);
      const records = items.map((item) => projectRecord(item, fieldNames));
      if (JSON.stringify(records).length > 12000) throw Error('feishu_page_limit');
      return {
        appToken: baseId,
        tableId,
        ...(selected ? { viewId: selected } : {}),
        records,
        nextPageToken
      };
    }
  ),
  officeRead(
    'feishu-vc.list-by-number',
    'meetings',
    '按会议号查询场次',
    'vc:meeting.meetingid:read',
    '按九位飞书会议号和最近 90 天内的 Unix 秒级起止时间查场次。用每场 id 单独查详情，不能合并同一会议号的场次。',
    z
      .strictObject({ meetingNo, startTime: seconds, endTime: seconds, ...paging })
      .refine(
        ({ startTime, endTime }) =>
          Number(endTime) > Number(startTime) && Number(endTime) - Number(startTime) <= 90 * 86400
      ),
    async ({ meetingNo, startTime, endTime, ...input }, get) => {
      const query = pageQuery(input, {
        meeting_no: meetingNo,
        start_time: startTime,
        end_time: endTime
      });
      const data = await get('vc/v1/meetings/list_by_no?' + query);
      return page(
        data,
        meeting.extend({ meeting_no: z.literal(meetingNo) }),
        input,
        'meeting_briefs'
      );
    }
  ),
  officeRead(
    'feishu-vc.get-meeting',
    'meetings',
    '查看会议详情',
    'vc:meeting.meetingevent:read',
    '按会议实例 ID 查看飞书视频会议的主题、起止时间（Unix 秒）、参会人数和纪要 ID。',
    z.strictObject({ meetingId }),
    async ({ meetingId }, get) => {
      const data = await get('vc/v1/meetings/' + meetingId);
      return meeting
        .extend({
          id: z.literal(meetingId),
          create_time: seconds.optional(),
          start_time: seconds.optional(),
          end_time: seconds.or(z.literal('0')).optional(),
          status: z.int().optional(),
          participant_count: z
            .string()
            .regex(/^\d{1,10}$/)
            .optional()
        })
        .parse(data.meeting);
    }
  ),
  officeRead(
    'feishu-vc.get-recording',
    'meetings',
    '获取会议录制链接',
    'vc:record:readonly',
    '按会议实例 ID 获取录制完成的飞书会议的妙记链接和时长（毫秒）。读取妙记内容需另行授权。',
    z.strictObject({ meetingId }),
    async ({ meetingId }, get) => {
      const data = await get('vc/v1/meetings/' + meetingId + '/recording');
      const { url, duration } = z
        .object({
          url: z
            .string()
            .max(4096)
            .regex(/^https:\/\//),
          duration: milliseconds
        })
        .parse(data.recording);
      const id = minuteToken.parse(url);
      return { meetingId, minuteToken: id, duration, url: new URL(url).origin + '/minutes/' + id };
    }
  ),
  officeRead(
    'feishu-vc.get-note',
    'meetings',
    '查看纪要文档引用',
    'vc:note:read',
    '按 note_id 查询智能纪要和逐字稿的 doc_token。artifact_type 为 1 表示纪要，2 表示逐字稿。读取文档需另行授权。',
    z.strictObject({ noteId: meetingId.describe('会议或妙记详情中的 note_id。') }),
    async ({ noteId }, get) => {
      const data = await get('vc/v1/notes/' + noteId + '?user_id_type=open_id');
      const note = z
        .object({
          create_time: seconds,
          artifacts: z
            .array(
              z.object({
                artifact_type: z.union([z.literal(1), z.literal(2)]),
                doc_token: token,
                create_time: seconds
              })
            )
            .max(20),
          note_source: z
            .object({ source_type: z.literal('meeting'), source_entity_id: meetingId })
            .optional()
        })
        .parse(data.note);
      return { noteId, ...note };
    }
  ),
  officeRead(
    'feishu-vc.search',
    'meetings',
    '搜索视频会议',
    'vc:meeting.search:read',
    '按关键词或带时区的开始时间范围（同时传 startTime 和 endTime）分页查飞书视频会议记录。通过结果 id 查看详情。',
    search,
    async ({ query, startTime, endTime, ...input }, request) => {
      const data = await request('vc/v1/meetings/search?' + pageQuery(input), {
        ...(query ? { query } : {}),
        ...(startTime
          ? { meeting_filter: { start_time: { start_time: startTime, end_time: endTime } } }
          : {})
      });
      return page(data, searchHit.extend({ id: meetingId }), input);
    }
  ),
  officeRead(
    'feishu-minutes.search',
    'minutes',
    '搜索妙记',
    'minutes:minutes.search:read',
    '按关键词或带时区的创建时间范围（同时传 startTime 和 endTime）分页查飞书妙记，按创建时间倒序。用结果 token 查询总结和待办。',
    search,
    async ({ query, startTime, endTime, ...input }, request) => {
      const data = await request('minutes/v1/minutes/search?' + pageQuery(input), {
        ...(query ? { query } : {}),
        ...(startTime
          ? { filter: { create_time: { start_time: startTime, end_time: endTime } } }
          : {}),
        sorter: 'create_time_desc'
      });
      return page(data, searchHit.extend({ token: minuteId }), input);
    }
  ),
  officeRead(
    'feishu-minutes.detail',
    'minutes',
    '读取妙记信息',
    'minutes:minutes.basic:read',
    '按飞书妙记链接或 24 位 token 核对标题、创建时间和时长（毫秒）以及关联的 note_id。',
    z.strictObject({ minuteToken }),
    async ({ minuteToken }, get) => {
      const data = await get('minutes/v1/minutes/' + minuteToken);
      const minute = z
        .object({
          token: z.literal(minuteToken),
          title: label,
          create_time: milliseconds.optional(),
          duration: milliseconds.optional(),
          note_id: meetingId.optional()
        })
        .parse(data.minute);
      return {
        minuteToken,
        title: minute.title,
        ...(minute.create_time ? { createTime: minute.create_time } : {}),
        ...(minute.duration ? { duration: minute.duration } : {}),
        ...(minute.note_id ? { noteId: minute.note_id } : {})
      };
    }
  ),
  officeRead(
    'feishu-minutes.artifacts',
    'minutes',
    '读取妙记总结和待办',
    'minutes:minutes.artifacts:read',
    '读取飞书妙记的 AI 总结（默认）或选择 part=todos 查看待办预览。按 nextOffset 续读，返回 null 表示相应产物未提供。',
    z.strictObject({ minuteToken, part: z.enum(['summary', 'todos']).optional(), offset }),
    async ({ minuteToken, part = 'summary', offset }, get) => {
      const data = await get('minutes/v1/minutes/' + minuteToken + '/artifacts');
      if (part === 'todos') {
        if (data.minute_todos == null) return { minuteToken, todos: null };
        const { items, nextOffset } = take(z.array(todo).parse(data.minute_todos), offset);
        return { minuteToken, todos: items, nextOffset };
      }
      if (data.summary == null) return { minuteToken, summary: null };
      const { content, nextOffset } = chunk(z.string().parse(data.summary), offset);
      return { minuteToken, summary: content, nextOffset };
    }
  )
];
