import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, rename, rm, mkdtemp, readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { SystemCalendarEvent } from '@keeco/contracts';
import { meetingJoinUrl } from '@keeco/contracts';

export const TENCENT_CLI_CALENDAR = 'tencent-cli-meetings';
export const TENCENT_CLI_VERSION = '1.0.19';
const binaryDigest = '739d5d68ee4ddfbb8ba39ebba03aae441d26c69b5f18f138f9de6da58abef3f7';
const packageDigest =
  'crhW1OhIhwgSJ6eaznS4AoAQYXIK/fToN2VHgHCNBi6JFG0XaEJkRbOTFuDbbMlNvH/FnWI1vEo3fw9Dv/S00A==';
const execute = promisify(execFile);
const failure = (message: string) =>
  Object.assign(new Error(message), { statusCode: 409, calendarCliPublicMessage: message });
const reference = z.string().uuidv7();
export type { CalendarCliDriver as TencentCliDriver } from './calendar-cli-driver.js';
import type { CalendarCliDriver as TencentCliDriver } from './calendar-cli-driver.js';
import { tencentCliLoginError } from './tencent-cli-errors.js';

export function tencentAuthorizationUrl(value: string) {
  const url = new URL(value);
  if (
    url.origin !== 'https://meeting.tencent.com' ||
    url.pathname !== '/marketplace/tencentmeeting-cli-auth.html' ||
    url.username ||
    url.password ||
    !/^[A-Za-z0-9_-]{6,128}$/.test(url.searchParams.get('code') ?? '') ||
    [...url.searchParams.keys()].some((key) => key !== 'code') ||
    url.hash
  )
    throw failure('腾讯会议返回了无效授权地址。');
  return url.toString();
}

const listSchema = z.object({
  data: z.object({
    meeting_info_list: z
      .array(
        z.object({
          meeting_id: z.string().min(1).max(200),
          sub_meeting_id: z.string().max(200).optional(),
          current_sub_meeting_id: z.string().max(200).optional(),
          has_more_sub_meeting: z.number().optional(),
          sub_meetings: z
            .array(
              z.object({
                sub_meeting_id: z.string().min(1).max(200),
                start_time: z.iso.datetime({ offset: true }),
                end_time: z.iso.datetime({ offset: true }),
                status: z.number()
              })
            )
            .max(5000)
            .optional(),
          subject: z.string().min(1).max(500),
          start_time: z.iso.datetime({ offset: true }),
          end_time: z.iso.datetime({ offset: true }),
          join_url: z.string().optional(),
          meeting_code: z
            .string()
            .regex(/^\d{9,12}$/)
            .optional(),
          status: z.string()
        })
      )
      .max(5000),
    next_page_token: z.string().max(4096).optional(),
    has_more: z.boolean().optional()
  })
});

export function parseTencentMeetings(raw: string, observedAt: string) {
  const { data } = listSchema.parse(JSON.parse(raw));
  const events: SystemCalendarEvent[] = data.meeting_info_list.flatMap((item) => {
    if (item.has_more_sub_meeting) throw failure('腾讯会议周期实例未返回完整，请稍后重试。');
    const instances = item.sub_meetings?.length
      ? item.sub_meetings.filter((value) => value.status === 0 || value.status === 1)
      : [item];
    return instances.map((instance) => {
      const startsAt = new Date(instance.start_time).toISOString(),
        endsAt = new Date(instance.end_time).toISOString();
      if (endsAt <= startsAt) throw failure('腾讯会议返回了无效时间。');
      const url = item.join_url ? meetingJoinUrl(item.join_url) : null;
      return {
        externalId: JSON.stringify([
          item.meeting_id,
          instance.sub_meeting_id ?? item.current_sub_meeting_id ?? null
        ]),
        title: item.subject,
        startsAt,
        endsAt,
        text: url && new URL(url).hostname === 'meeting.tencent.com' ? url : '',
        ...(item.meeting_code ? { meetingCode: item.meeting_code } : {}),
        status: 'scheduled' as const,
        revisionAt: observedAt,
        allDay: false
      };
    });
  });
  return { events, next: data.next_page_token ?? '', hasMore: data.has_more === true };
}

/** Fixed official binary, isolated account/profile directories, no shell or arbitrary CLI arguments. */
export function createTencentCliDriver(root: string): TencentCliDriver {
  const available = process.platform === 'darwin' && process.arch === 'arm64';
  const binary = join(root, 'tools', `tmeet-${TENCENT_CLI_VERSION}`);
  let installing: Promise<string> | undefined;
  async function executable(signal?: AbortSignal) {
    if (!available) throw failure('当前设备尚未支持腾讯会议直接授权，请使用日历同步。');
    if (installing) return installing;
    installing = (async () => {
      if (
        await readFile(binary)
          .then((bytes) => createHash('sha256').update(bytes).digest('hex') === binaryDigest)
          .catch(() => false)
      )
        return binary;
      const tools = join(root, 'tools');
      await mkdir(tools, { recursive: true, mode: 0o700 });
      const staging = await mkdtemp(join(tools, 'install-'));
      try {
        const response = await fetch(
          `https://registry.npmjs.org/@tencentcloud/tmeet/-/tmeet-${TENCENT_CLI_VERSION}.tgz`,
          {
            signal: signal
              ? AbortSignal.any([signal, AbortSignal.timeout(60000)])
              : AbortSignal.timeout(60000),
            redirect: 'error'
          }
        );
        if (!response.ok || !response.body) throw failure('腾讯会议组件下载失败，请重试。');
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > 24 * 1024 * 1024) throw failure('腾讯会议组件大小异常。');
          chunks.push(chunk);
        }
        const bytes = Buffer.concat(chunks);
        if (createHash('sha512').update(bytes).digest('base64') !== packageDigest)
          throw failure('腾讯会议组件校验失败。');
        const archive = join(staging, 'package.tgz');
        await writeFile(archive, bytes, { mode: 0o600 });
        await execute(
          '/usr/bin/tar',
          [
            '-xzf',
            archive,
            '-C',
            staging,
            'package/dist/tmeet-macOS-AppleSilicon',
            'package/LICENSE'
          ],
          { signal, timeout: 15000 }
        );
        const content = await readFile(join(staging, 'package/dist/tmeet-macOS-AppleSilicon'));
        if (createHash('sha256').update(content).digest('hex') !== binaryDigest)
          throw failure('腾讯会议程序校验失败。');
        const ready = join(staging, 'tmeet');
        await writeFile(
          join(tools, 'LICENSE.tencent-meeting-cli'),
          await readFile(join(staging, 'package/LICENSE')),
          { mode: 0o600 }
        );
        await writeFile(ready, content, { mode: 0o700 });
        await rename(ready, binary);
        return binary;
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    })().finally(() => {
      installing = undefined;
    });
    return installing;
  }
  function directory(ownerId: string, profileId: string) {
    return join(root, 'owners', reference.parse(ownerId), reference.parse(profileId));
  }
  function env(ownerId: string, profileId: string) {
    const dir = directory(ownerId, profileId);
    return {
      // macOS security resolves the user's keychain through HOME. The desktop
      // backend has a contained HOME with no login keychain. Only this trusted
      // official subprocess uses the OS account's home; both CLI data paths
      // remain explicitly scoped to the KeeCo account/profile below.
      HOME: userInfo().homedir,
      PATH: '/usr/bin:/bin',
      TMPDIR: process.env.TMPDIR,
      LANG: 'en_US.UTF-8',
      TZ: 'Asia/Shanghai',
      TMEET_CLI_CONFIG_DIR: join(dir, 'auth'),
      TMEET_CLI_DATA_DIR: join(dir, 'data')
    };
  }
  async function run(ownerId: string, profileId: string, args: string[], signal?: AbortSignal) {
    try {
      return (
        await execute(await executable(signal), args, {
          env: env(ownerId, profileId),
          signal,
          timeout: 60000,
          maxBuffer: 8 * 1024 * 1024
        })
      ).stdout;
    } catch (cause) {
      // Raw output can contain private meeting content. Only fixed errors leave this adapter.
      throw Object.assign(
        new Error('腾讯会议查询失败，请重新授权或稍后重试。', {
          cause: { name: cause instanceof Error ? cause.name : 'CliFailure' }
        }),
        { statusCode: 502 }
      );
    }
  }
  return {
    available,
    async login(ownerId, profileId, signal, onUrl) {
      const path = await executable(signal);
      await mkdir(directory(ownerId, profileId), { recursive: true, mode: 0o700 });
      await new Promise<void>((resolve, reject) => {
        const child = spawn(path, ['auth', 'login', '--no-browser'], {
          env: env(ownerId, profileId),
          signal,
          stdio: ['ignore', 'pipe', 'pipe']
        });
        let output = '',
          errorOutput = '',
          received = false;
        const timer = setTimeout(() => child.kill('SIGKILL'), 310000);
        let forceStop: ReturnType<typeof setTimeout> | undefined;
        const abort = () => {
          forceStop = setTimeout(() => child.kill('SIGKILL'), 2000);
        };
        signal.addEventListener('abort', abort, { once: true });
        child.stdout.on('data', (chunk: Buffer) => {
          output += chunk.toString('utf8');
          if (output.length > 16384) {
            child.kill('SIGKILL');
            return;
          }
          const match = output.match(/authorize url:\s*(https:\/\/[^\s]+)/u);
          if (match && !received) {
            try {
              onUrl(tencentAuthorizationUrl(match[1]!));
              received = true;
            } catch {
              child.kill('SIGKILL');
            }
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          // Classify locally; raw CLI output must never reach logs or the renderer.
          errorOutput = (errorOutput + chunk.toString('utf8')).slice(-16384);
        });
        child.once('error', () => {
          /* The close event owns cleanup, including abort. */
        });
        child.once('close', async (code) => {
          clearTimeout(timer);
          if (forceStop) clearTimeout(forceStop);
          signal.removeEventListener('abort', abort);
          if (code === 0 && received && !signal.aborted && output.includes('Login successful.'))
            resolve();
          else {
            // The CLI replaces detailed failures with a generic stderr error;
            // classify its bounded private log before profile cleanup, never emit it.
            const logs = join(directory(ownerId, profileId), 'auth', 'logs');
            try {
              for (const name of (await readdir(logs))
                .filter((name) => /^tmeet-\d{4}-\d{2}-\d{2}(\.\d+)?\.log$/.test(name))
                .slice(-4)) {
                const path = join(logs, name),
                  stat = await lstat(path);
                if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 1024 * 1024)
                  errorOutput += await readFile(path, 'utf8');
              }
            } catch {
              /* Classification falls back to the fixed exit error. */
            }
            reject(
              failure(tencentCliLoginError(`${output}\n${errorOutput}`, code, signal.aborted))
            );
          }
        });
      });
    },
    async identity(ownerId, profileId, signal) {
      const output = await run(ownerId, profileId, ['auth', 'status'], signal);
      const openId = output.match(/^\s*OpenId:\s*([A-Za-z0-9_]+)\s*$/mu)?.[1];
      if (!/^Logged in\s*$/mu.test(output) || !openId || /RefreshToken:\s*expired/u.test(output))
        throw failure('腾讯会议授权已失效，请重新授权。');
      const username = output
        .match(/^[ \t]*UserName:[ \t]*([^\r\n]*)/mu)?.[1]
        ?.trim()
        .slice(0, 100);
      return {
        openId,
        label:
          username && /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(username)
            ? username
            : '腾讯会议账号'
      };
    },
    async read(ownerId, profileId, from, to, signal) {
      const events: SystemCalendarEvent[] = [],
        seen = new Set<string>();
      let token = '';
      for (let page = 0; page < 100; page++) {
        const args = [
          'meeting',
          'list',
          '--format',
          'json',
          '--page-size',
          '20',
          '--show-all-sub',
          '1',
          '--start',
          from,
          '--end',
          to
        ];
        if (token) args.push('--page-token', token);
        const result = parseTencentMeetings(
          await run(ownerId, profileId, args, signal),
          new Date().toISOString()
        );
        events.push(
          ...result.events.filter((event) => event.startsAt! < to && event.endsAt! > from)
        );
        if (events.length > 5000) throw failure('会议数量超过同步上限。');
        if (!result.next && !result.hasMore) return { events, cancelledIds: [] };
        if (!result.next || seen.has(result.next)) throw failure('腾讯会议分页不完整，请重试。');
        token = result.next;
        seen.add(token);
      }
      throw failure('腾讯会议分页超过同步上限。');
    },
    async remove(ownerId, profileId) {
      // Deleting only this host-owned encrypted profile revokes local use, not the provider grant.
      await rm(directory(ownerId, profileId), { recursive: true, force: true });
    }
  };
}
