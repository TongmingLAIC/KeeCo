import type { HostRoute } from './host-route.js';
import {
  meetingReadCursorSchema,
  meetingSnapshot,
  type MeetingCatalogQuery,
  type SessionMeeting
} from './meeting.js';

/** The caller's meetings, already bound to the caller and the host's policy. */
export interface MeetingRouteContext {
  catalog(query: MeetingCatalogQuery): Promise<unknown>;
  get(sessionId: string, history: boolean): Promise<{ meeting: SessionMeeting | null }>;
  command(sessionId: string, command: unknown): Promise<{ meeting: SessionMeeting | null }>;
}

const cursorOf = (query: unknown) => {
  const parsed = meetingReadCursorSchema.safeParse(query);
  if (!parsed.success) throw Object.assign(new Error('转写读取位置无效。'), { statusCode: 400 });
  return parsed.data;
};
const sessionOf = (params: unknown) => String((params as { sessionId?: unknown }).sessionId ?? '');

type Route = HostRoute<MeetingRouteContext>;

export const listMeetingsRoute = {
  method: 'GET',
  path: '/api/v1/meetings',
  operation: 'meeting.list' as const,
  handler: (ctx, { query }) => ctx.catalog(query as MeetingCatalogQuery)
} satisfies Route;

export const getSessionMeetingRoute = {
  method: 'GET',
  path: '/api/v1/sessions/:sessionId/meeting',
  operation: 'meeting.get' as const,
  async handler(ctx, { params, query }) {
    const cursor = cursorOf(query);
    const history = (query as { history?: unknown }).history === '1';
    return meetingSnapshot(await ctx.get(sessionOf(params), history), cursor, history);
  }
} satisfies Route;

export const commandSessionMeetingRoute = {
  method: 'POST',
  path: '/api/v1/sessions/:sessionId/meeting',
  operation: 'meeting.command' as const,
  sameOrigin: true,
  async handler(ctx, { params, query, body }) {
    const cursor = cursorOf(query);
    return meetingSnapshot(await ctx.command(sessionOf(params), body), cursor);
  }
} satisfies Route;

export const meetingRoutes = [
  listMeetingsRoute,
  getSessionMeetingRoute,
  commandSessionMeetingRoute
];
