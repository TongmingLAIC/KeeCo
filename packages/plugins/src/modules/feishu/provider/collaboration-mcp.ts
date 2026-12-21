import { z } from 'zod';
import { localTool } from './catalog-request.js';
import { token } from './domain-protocol.js';

const coordinate = z.number().min(-132070).max(132070);
const size = z.number().positive().max(132070);
const textNode = z.strictObject({
  x: coordinate,
  y: coordinate,
  width: size.optional(),
  height: size.optional(),
  text: z.string().max(1024).regex(/\S/)
});
const appendText = localTool(
  {
    name: 'board.whiteboard.node.create',
    title: '追加画板文本节点',
    service: 'board',
    method: 'POST',
    path: '/open-apis/board/v1/whiteboards/{whiteboard_id}/nodes',
    risk: 'write',
    scopes: [['board:whiteboard:node:create']]
  },
  '向已有飞书画板追加纯文本节点。先核对画板 token、文本和位置，x、y 为画布上的像素坐标。保留已有节点。',
  z.strictObject({
    path: z.strictObject({ whiteboard_id: token.min(22).max(27) }),
    data: z.strictObject({ nodes: z.array(textNode).min(1).max(100) })
  }),
  ({ path, data }, requestId) => {
    const client_token = requestId();
    return {
      method: 'POST',
      path: 'board/v1/whiteboards/' + path.whiteboard_id + '/nodes',
      params: { user_id_type: 'open_id', client_token },
      data: {
        overwrite: false,
        nodes: data.nodes.map(({ text, ...geometry }) => ({
          type: 'text_shape',
          ...geometry,
          text: { text }
        }))
      },
      read(value) {
        const { ids } = z
          .object({
            client_token: z.literal(client_token),
            ids: z
              .array(z.string().max(100).regex(/^\S+$/))
              .length(data.nodes.length)
              .refine((items) => new Set(items).size === items.length)
          })
          .parse(value);
        return { whiteboard_id: path.whiteboard_id, ids };
      }
    };
  }
);

const id = z.string().regex(/^[1-9]\d{0,19}$/);
const seconds = z
  .string()
  .regex(/^\d{10}$/)
  .describe('Unix 秒级时间戳。');
const paging = (max: number) => ({
  page_size: z.int().min(1).max(max).optional(),
  page_token: z.string().max(4096).regex(/\S/).optional()
});
const page = z.object({ has_more: z.boolean(), page_token: z.string().optional() });
const hasCursor = (value: z.output<typeof page>) => !value.has_more || !!value.page_token?.trim();

const listByNumber = localTool(
  {
    name: 'vc.meeting.list_by_no',
    title: '按会议号查询视频会议',
    service: 'vc',
    method: 'GET',
    path: '/open-apis/vc/v1/meetings/list_by_no',
    risk: 'read',
    scopes: [['vc:meeting.meetingid:read'], ['vc:meeting:readonly']]
  },
  '用 9 位会议号和最近 90 天内的时间范围查询各场会议的 ID。逐场用返回的 id 调用 vc.meeting.get 核对实际起止时间，不能按会议号合并场次。',
  z.strictObject({
    params: z
      .strictObject({
        meeting_no: z.string().regex(/^\d{9}$/),
        start_time: seconds,
        end_time: seconds,
        ...paging(50)
      })
      .refine(({ start_time, end_time }) => {
        const duration = Number(end_time) - Number(start_time);
        return duration > 0 && duration <= 90 * 86400;
      })
  }),
  ({ params }) => ({
    method: 'GET',
    path: 'vc/v1/meetings/list_by_no',
    params,
    // Meeting brief responses can also carry a password and a join link.
    read: (value) =>
      page
        .extend({
          meeting_briefs: z.array(
            z.object({
              id,
              meeting_no: z.literal(params.meeting_no),
              topic: z.string().optional(),
              note_id: id.optional()
            })
          )
        })
        .refine(hasCursor)
        .parse(value)
  })
);

const member = z.object({ id: z.string().optional(), user_type: z.int().optional() });
const participant = member.extend({
  first_join_time: z.string().optional(),
  final_leave_time: z.string().optional(),
  in_meeting_duration: z.string().optional(),
  is_host: z.boolean().optional(),
  is_cohost: z.boolean().optional(),
  is_external: z.boolean().optional(),
  status: z.int().optional()
});
const artifactToken = z.union([token, z.literal('')]).optional();
const meetingDetail = localTool(
  {
    name: 'vc.meeting.get',
    title: '查看视频会议详情',
    service: 'vc',
    method: 'GET',
    path: '/open-apis/vc/v1/meetings/{meeting_id}',
    risk: 'read',
    scopes: [['vc:meeting.meetingevent:read'], ['vc:meeting:readonly']]
  },
  '按会议实例 ID 查看详情，时间为 Unix 秒。仅在需要查询参会情况时设置 with_participants。query_mode 为 1 时只查纪要与逐字稿引用。',
  z.strictObject({
    path: z.strictObject({
      meeting_id: id.describe('会议实例 ID，来自 vc.meeting.list_by_no 等。')
    }),
    params: z
      .strictObject({
        query_mode: z.union([z.literal(0), z.literal(1)]).optional(),
        user_id_type: z.literal('open_id').optional(),
        with_participants: z.boolean().optional(),
        with_meeting_ability: z.literal(false).optional()
      })
      .refine((p) => p.query_mode !== 1 || !p.with_participants)
      .optional()
  }),
  ({ path, params }) => ({
    method: 'GET',
    path: 'vc/v1/meetings/' + path.meeting_id,
    ...(params ? { params } : {}),
    read(raw) {
      if (params?.query_mode === 1)
        return z
          .object({
            related_artifacts: z.object({
              note_doc_token: artifactToken,
              verbatim_doc_token: artifactToken
            })
          })
          .parse(raw);
      return z
        .object({
          meeting: z.object({
            id: z.literal(path.meeting_id),
            meeting_no: z.string().optional(),
            topic: z.string().optional(),
            create_time: seconds.optional(),
            start_time: seconds.optional(),
            end_time: z.union([seconds, z.literal('0')]).optional(),
            status: z.int().optional(),
            host_user: member.optional(),
            meeting_connect: z.boolean().optional(),
            participant_count: z.string().optional(),
            participant_count_accumulated: z.string().optional(),
            note_id: id.optional(),
            ...(params?.with_participants ? { participants: z.array(participant).optional() } : {})
          })
        })
        .parse(raw);
    }
  })
);

const users = z
  .array(z.string().regex(/^ou_[A-Za-z0-9_-]{1,100}$/))
  .min(1)
  .max(128);
const time = z.iso.datetime({ offset: true });
const filters = z
  .strictObject({
    organizer_ids: users.optional(),
    participant_ids: users.optional(),
    start_time: z
      .strictObject({ start_time: time, end_time: time })
      .refine(({ start_time, end_time }) => Date.parse(start_time) <= Date.parse(end_time))
      .optional()
  })
  .refine((value) => Object.keys(value).length > 0);

const searchMeetings = localTool(
  {
    name: 'vc.meeting.search',
    title: '搜索视频会议记录',
    service: 'vc',
    method: 'POST',
    path: '/open-apis/vc/v1/meetings/search',
    risk: 'read',
    scopes: [['vc:meeting.search:read']]
  },
  '仅限已获授权的飞书自建应用。按关键词、组织者或参会人 open_id、带时区的开始时间范围搜索本人可见的会议记录。',
  z.strictObject({
    params: z.strictObject(paging(30)).optional(),
    data: z
      .strictObject({
        query: z.string().max(50).regex(/\S/).optional(),
        meeting_filter: filters.optional()
      })
      .refine(({ query, meeting_filter }) => !!query || !!meeting_filter)
  }),
  ({ params, data }) => ({
    method: 'POST',
    path: 'vc/v1/meetings/search',
    ...(params ? { params } : {}),
    data,
    read: (value) =>
      page
        .extend({
          total: z.int().nonnegative(),
          items: z.array(
            z.object({
              id,
              display_info: z.string().optional(),
              meta_data: z.object({ description: z.string().optional() }).optional()
            })
          )
        })
        .refine(hasCursor)
        .parse(value)
  })
);

const recording = localTool(
  {
    name: 'vc.meeting.recording.get',
    title: '获取视频会议录制链接',
    service: 'vc',
    method: 'GET',
    path: '/open-apis/vc/v1/meetings/{meeting_id}/recording',
    risk: 'read',
    scopes: [['vc:record:readonly']]
  },
  '用会议 ID 获取本人会议历史中可见且已录制完成的妙记链接和时长（毫秒）。',
  z.strictObject({ path: z.strictObject({ meeting_id: id }) }),
  ({ path }) => ({
    method: 'GET',
    path: 'vc/v1/meetings/' + path.meeting_id + '/recording',
    read: (value) =>
      z
        .object({
          recording: z.object({
            url: z
              .string()
              .url()
              .regex(
                /^https:\/\/(?:[a-z0-9-]+\.)*(?:feishu\.cn|larkoffice\.com|larksuite\.com)\/minutes\/[A-Za-z0-9_-]{24}\/?$/
              ),
            duration: z.string().regex(/^\d{1,15}$/)
          })
        })
        .parse(value)
  })
);

const meetingNote = localTool(
  {
    name: 'vc.note.get',
    title: '查询智能纪要和逐字稿文档',
    service: 'vc',
    method: 'GET',
    path: '/open-apis/vc/v1/notes/{note_id}',
    risk: 'read',
    scopes: [['vc:note:read']]
  },
  '仅限已获授权的飞书自建应用。按 note_id 查询本人可见的纪要文档（artifact_type 1）和逐字稿文档（2）的 doc_token。读取正文需要另行授权。',
  z.strictObject({ path: z.strictObject({ note_id: id }) }),
  ({ path }) => ({
    method: 'GET',
    path: 'vc/v1/notes/' + path.note_id,
    params: { user_id_type: 'open_id' },
    read: (value) =>
      z
        .object({
          note: z.object({
            create_time: seconds,
            artifacts: z.array(
              z.object({
                artifact_type: z.union([z.literal(1), z.literal(2)]),
                create_time: seconds,
                doc_token: token
              })
            ),
            note_source: z
              .object({ source_type: z.literal('meeting'), source_entity_id: id })
              .optional()
          })
        })
        .parse(value)
  })
);

export const collaborationTools = [
  appendText,
  listByNumber,
  meetingDetail,
  searchMeetings,
  recording,
  meetingNote
];
