import { execFile, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  systemCalendarRequest,
  systemCalendarReply,
  type SystemCalendarPort,
  type SystemCalendarReply,
  type SystemCalendarRequest,
  type SystemCalendarEvent
} from '@keeco/contracts/desktop-host';

/** The executable is a host-selected bundled helper; never supplied by a caller. */
export function createSystemCalendar(
  executable: string,
  supported: boolean
): SystemCalendarPort & { dispose(): void } {
  const children = new Set<ChildProcess>();
  let closed = false;
  const port = createCalendarPager(async (request) => {
    if (closed) throw new Error('系统日历已关闭');
    if (children.size >= 2) throw new Error('系统日历正在处理请求，请稍后重试');
    if (!supported || !existsSync(executable)) return { permission: 'unavailable' };
    return new Promise<SystemCalendarReply>((resolve, reject) => {
      const child = execFile(
        executable,
        [],
        {
          timeout: request.action === 'authorize' ? 180_000 : 30_000,
          maxBuffer: 8 * 1024 * 1024,
          encoding: 'utf8',
          windowsHide: true
        },
        (error, stdout) => {
          if (error) {
            reject(new Error('无法读取系统日历，请检查权限后重试'));
            return;
          }
          try {
            resolve(systemCalendarReply.parse(JSON.parse(stdout)));
          } catch {
            reject(new Error('系统日历返回了无效数据'));
          }
        }
      );
      children.add(child);
      child.once('close', () => children.delete(child));
      child.stdin?.on('error', () => {});
      child.stdin?.end(
        JSON.stringify(
          request.action === 'read'
            ? {
                ...request,
                from: new Date(request.from).toISOString(),
                to: new Date(request.to).toISOString()
              }
            : request
        )
      );
    });
  });
  return Object.assign(port, {
    dispose() {
      closed = true;
      for (const child of children) child.kill('SIGKILL');
      children.clear();
    }
  });
}

/** Bounded immutable pages keep the private host channel below its 64 KiB limit. */
export function createCalendarPager(
  read: SystemCalendarPort,
  now = () => Date.now()
): SystemCalendarPort {
  const pages = new Map<string, { key: string; events: SystemCalendarEvent[]; expires: number }>();
  let flight = false;
  return async (body: SystemCalendarRequest) => {
    const request = systemCalendarRequest.parse(body);
    for (const [key, value] of pages) if (value.expires <= now()) pages.delete(key);
    if (request.action !== 'read') {
      const value = systemCalendarReply.parse(await read(request));
      if (value.permission !== 'granted') {
        pages.clear();
        return { permission: value.permission };
      }
      if (Buffer.byteLength(JSON.stringify(value)) > 48 * 1024)
        throw new Error('日历列表超过容量限制');
      return value;
    }
    const key = JSON.stringify([request.calendarId, request.from, request.to]);
    let events: SystemCalendarEvent[];
    if (request.cursor) {
      const saved = pages.get(request.cursor);
      if (!saved || saved.key !== key) throw new Error('日历同步已过期，请重试');
      pages.delete(request.cursor);
      events = saved.events;
    } else {
      if (flight) throw new Error('日历正在同步，请稍后重试');
      flight = true;
      let reply: SystemCalendarReply;
      try {
        reply = systemCalendarReply.parse(await read(request));
      } finally {
        flight = false;
      }
      if (reply.permission !== 'granted') {
        pages.clear();
        return { permission: reply.permission };
      }
      if (!reply.events || reply.cursor) throw new Error('系统日历快照不完整');
      events = reply.events;
      for (const [cursor, value] of pages) if (value.key === key) pages.delete(cursor);
    }
    // A cursor grants no OS authority. Recheck even for immutable cached pages,
    // and after the initial helper read so a revoked snapshot is never returned.
    let permission: SystemCalendarReply['permission'];
    try {
      permission = systemCalendarReply.parse(await read({ action: 'status' })).permission;
    } catch (error) {
      pages.clear();
      throw error;
    }
    if (permission !== 'granted') {
      pages.clear();
      return { permission };
    }
    const chunk: SystemCalendarEvent[] = [];
    let bytes = 256;
    for (const event of events) {
      const size = Buffer.byteLength(JSON.stringify(event)) + 1;
      if (bytes + size > 48 * 1024) break;
      chunk.push(event);
      bytes += size;
    }
    if (events.length && !chunk.length) throw new Error('单条日程超过容量限制');
    if (chunk.length === events.length) return { permission: 'granted', events: chunk };
    if (pages.size >= 8) throw new Error('日历同步数量超过限制');
    const cursor = randomBytes(24).toString('hex'); // ephemeral transport cursor, never an entity ID
    pages.set(cursor, { key, events: events.slice(chunk.length), expires: now() + 60_000 });
    return { permission: 'granted', events: chunk, cursor };
  };
}
