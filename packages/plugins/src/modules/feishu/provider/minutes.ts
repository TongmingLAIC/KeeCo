import { ZodError, z } from 'zod';
import {
  ConnectionInvokeError,
  ConnectorInvokeError,
  EgressError,
  type ConnectorDefinition,
  type ConnectorExec
} from '@keeco/connections';
import { collectPages, feishuDomainOperations } from './domain-protocol.js';
import { feishuDomainTransport } from './domain-readers.js';
import { reference } from './workspace.js';

const minuteToken = z
  .string()
  .min(1)
  .max(4096)
  .describe(
    '飞书妙记 token 或 /minutes/ 链接，例如 "obcnlun9e14l7r498rr111b7" 或 https://xxx.feishu.cn/minutes/obcnlun9e14l7r498rr111b7'
  );
const isoTime = z
  .string()
  .min(1)
  .max(64)
  .describe('ISO 8601 时间，支持时区偏移，例如 2026-11-01T00:00:00+08:00');

const minuteInput = z.object({ minuteToken }).strict();

const searchInput = z
  .object({
    query: z.string().max(200).optional().describe('搜索关键词'),
    ownerIds: z.array(z.string().min(1)).max(20).optional().describe('所有者 open_id 列表'),
    participantIds: z.array(z.string().min(1)).max(20).optional().describe('参与者 open_id 列表'),
    startTime: isoTime
      .optional()
      .describe('创建时间起点，ISO 8601，支持时区偏移，例如 2026-11-01T00:00:00+08:00'),
    endTime: isoTime
      .optional()
      .describe('创建时间终点，ISO 8601，支持时区偏移，例如 2026-11-28T23:59:59+08:00')
  })
  .strict();

const artifactsInput = z
  .object({
    minuteToken,
    summary: z.boolean().optional().describe('是否返回 AI 总结'),
    todo: z.boolean().optional().describe('是否返回待办'),
    chapter: z.boolean().optional().describe('是否返回章节'),
    keyword: z.boolean().optional().describe('是否返回关键词'),
    transcript: z.boolean().optional().describe('是否返回逐字稿')
  })
  .strict();

const readTranscriptOperation = feishuDomainOperations.find(
  (entry) => entry.connectorId === 'feishu-meetings' && entry.id === 'read-transcript'
);
if (!readTranscriptOperation) throw new Error('feishu_minutes_operation_missing');
const readTranscript = readTranscriptOperation.read;

const part = encodeURIComponent;

const searchItem = z
  .object({
    token: z.string().optional(),
    display_info: z.string().optional(),
    meta_data: z
      .object({ description: z.string().optional(), app_link: z.string().optional() })
      .passthrough()
      .optional()
  })
  .passthrough();

const minuteBasic = z
  .object({
    title: z.string().optional(),
    note_id: z.string().optional(),
    status: z.string().optional()
  })
  .passthrough();

const artifactEnvelope = z
  .object({
    summary: z.string().optional(),
    minute_todos: z.array(z.json()).optional(),
    minute_chapters: z.array(z.json()).optional(),
    keywords: z.array(z.json()).optional(),
    transcript: z.string().optional()
  })
  .passthrough();

/** Chat-facing Minutes reads. The domain reader stays application-only; this
 * connector exposes transcript, search, detail and artifact reads through the
 * user OAuth lane. */
export function createFeishuMinutesConnector(): ConnectorDefinition {
  return {
    id: 'feishu-minutes',
    provider: 'feishu',
    version: '1.0.0',
    operations: [
      {
        id: 'read-transcript',
        title: '读取飞书妙记转写',
        description:
          '核对飞书妙记的发言原文。传入 minuteToken 或妙记链接，读取带发言人和时间戳的转写文本 content。',
        version: '1.0.0',
        effect: 'none',
        requiredScopes: [],
        requiredScopeAlternatives: [['minutes:minutes.transcript:export']],
        resourceType: 'feishu.minute',
        dataClasses: ['personal-read'],
        credentialIdentities: ['user'],
        inputSchema: z.toJSONSchema(minuteInput),
        timeoutMs: 60_000
      },
      {
        id: 'search',
        title: '搜索飞书妙记',
        description:
          '查找飞书妙记中的会议纪要。可按关键词、所有者、参与者和妙记创建时间（startTime、endTime，带时区的 ISO 8601）搜索。将选中结果的 token 作为 minuteToken 传给 artifacts，引用时保留 meta_data.app_link（如有）。',
        version: '1.0.0',
        effect: 'none',
        requiredScopes: [],
        requiredScopeAlternatives: [['minutes:minutes.search:read']],
        resourceType: 'feishu.minute',
        dataClasses: ['personal-read'],
        credentialIdentities: ['user'],
        inputSchema: z.toJSONSchema(searchInput),
        timeoutMs: 60_000
      },
      {
        id: 'detail',
        title: '读取飞书妙记基础信息',
        description:
          '用飞书妙记搜索结果的 token 或妙记链接作为 minuteToken，核对标题 title 和关联的智能纪要标识 noteId。',
        version: '1.0.0',
        effect: 'none',
        requiredScopes: [],
        requiredScopeAlternatives: [['minutes:minutes.basic:read']],
        resourceType: 'feishu.minute',
        dataClasses: ['personal-read'],
        credentialIdentities: ['user'],
        inputSchema: z.toJSONSchema(minuteInput),
        timeoutMs: 60_000
      },
      {
        id: 'artifacts',
        title: '读取飞书妙记产物',
        description:
          '读取飞书会议纪要。将妙记链接或搜索结果的 token 传入 minuteToken，按需设 summary=true 获取总结、todo=true 获取会议待办 todos。未指定内容时还会返回章节、关键词和逐字稿。',
        version: '1.0.0',
        effect: 'none',
        requiredScopes: [],
        requiredScopeAlternatives: [['minutes:minutes.artifacts:read']],
        resourceType: 'feishu.minute',
        dataClasses: ['personal-read'],
        credentialIdentities: ['user'],
        inputSchema: z.toJSONSchema(artifactsInput),
        timeoutMs: 60_000
      }
    ],
    async invoke(operation, input, exec: ConnectorExec) {
      try {
        if (operation === 'search') {
          const parsed = searchInput.safeParse(input);
          if (!parsed.success)
            throw new ConnectorInvokeError('feishu_invalid_input', '请检查妙记搜索参数。');
          const filter: Record<string, unknown> = {};
          if (parsed.data.ownerIds?.length) filter.owner_ids = parsed.data.ownerIds;
          if (parsed.data.participantIds?.length)
            filter.participant_ids = parsed.data.participantIds;
          if (parsed.data.startTime || parsed.data.endTime)
            filter.create_time = {
              ...(parsed.data.startTime ? { start_time: parsed.data.startTime } : {}),
              ...(parsed.data.endTime ? { end_time: parsed.data.endTime } : {})
            };
          const body = JSON.stringify({
            ...(parsed.data.query ? { query: parsed.data.query } : {}),
            ...(Object.keys(filter).length ? { filter } : {}),
            sorter: 'create_time_desc'
          });
          return {
            items: await collectPages(
              feishuDomainTransport(exec),
              (cursor) =>
                `minutes/v1/minutes/search?${new URLSearchParams({
                  page_size: '20',
                  ...(cursor ? { page_token: cursor } : {})
                })}`,
              searchItem,
              { method: 'POST', body }
            )
          };
        }

        if (operation === 'detail') {
          const parsed = minuteInput.safeParse(input);
          if (!parsed.success)
            throw new ConnectorInvokeError(
              'feishu_invalid_input',
              '请提供有效的飞书妙记 token 或 /minutes/ 链接。'
            );
          const id = reference(parsed.data.minuteToken, 'minutes');
          const basic = minuteBasic.parse(
            await feishuDomainTransport(exec).json(`minutes/v1/minutes/${part(id)}`)
          );
          return {
            minuteToken: id,
            title: basic.title ?? '',
            noteId: basic.note_id ?? null
          };
        }

        if (operation === 'artifacts') {
          const parsed = artifactsInput.safeParse(input);
          if (!parsed.success)
            throw new ConnectorInvokeError(
              'feishu_invalid_input',
              '请提供有效的飞书妙记 token 或 /minutes/ 链接。'
            );
          const id = reference(parsed.data.minuteToken, 'minutes');
          const artifacts = artifactEnvelope.parse(
            await feishuDomainTransport(exec).json(`minutes/v1/minutes/${part(id)}/artifacts`)
          );
          // No flag means all artifacts, so the model does not need to know the
          // exact flag names to read a whole minute.
          const all =
            !parsed.data.summary &&
            !parsed.data.todo &&
            !parsed.data.chapter &&
            !parsed.data.keyword &&
            !parsed.data.transcript;
          const result: Record<string, unknown> = { minuteToken: id };
          if (all || parsed.data.summary) result.summary = artifacts.summary ?? '';
          if (all || parsed.data.todo) result.todos = artifacts.minute_todos ?? [];
          if (all || parsed.data.chapter) result.chapters = artifacts.minute_chapters ?? [];
          if (all || parsed.data.keyword) result.keywords = artifacts.keywords ?? [];
          if (all || parsed.data.transcript) result.transcript = artifacts.transcript ?? '';
          return result;
        }

        if (operation !== 'read-transcript')
          throw new ConnectorInvokeError('feishu_invalid_input', '飞书读取参数无效。');
        const parsed = minuteInput.safeParse(input);
        if (!parsed.success)
          throw new ConnectorInvokeError(
            'feishu_invalid_input',
            '请提供有效的飞书妙记 token 或 /minutes/ 链接。'
          );
        const id = reference(parsed.data.minuteToken, 'minutes');
        return await readTranscript({ minuteToken: id }, feishuDomainTransport(exec));
      } catch (error) {
        exec.signal.throwIfAborted();
        if (error instanceof ZodError)
          throw new ConnectorInvokeError(
            'feishu_invalid_input',
            '请提供有效的飞书妙记 token（24 位）或 /minutes/ 链接。'
          );
        if (error instanceof ConnectorInvokeError && error.code === 'feishu_permission_denied')
          throw new ConnectorInvokeError(
            'feishu_permission_denied',
            '当前账号没有该妙记的访问权限，请确认妙记在同一租户，或先在飞书里把转写共享给应用。'
          );
        if (
          error instanceof ConnectionInvokeError ||
          error instanceof EgressError ||
          error instanceof ConnectorInvokeError
        )
          throw error;
        throw new ConnectorInvokeError(
          'feishu_response_invalid',
          '飞书返回的数据不完整或格式无效，请稍后重试。'
        );
      }
    }
  };
}
