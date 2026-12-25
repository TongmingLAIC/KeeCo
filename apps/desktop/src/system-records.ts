import { execFile, type ChildProcess } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  isSystemRecordWrite,
  parseSystemRecordsReply,
  systemRecordActions,
  type SystemRecordAction,
  type SystemRecordDomain,
  type SystemRecordInput,
  type SystemRecordsReply,
  type SystemRecordsRequest
} from '@keeco/contracts/desktop-host';
import type { SystemRecordsHost } from './control-core.js';
import { contactFile, eventFile } from './system-record-files.js';

const PAGE_BYTES = 48 * 1024;
const actions = Object.keys(systemRecordActions) as SystemRecordAction[];

/** Cuts a page to what one line of the control channel holds. The rest follows by cursor. */
export function fitPage(
  request: SystemRecordsRequest,
  reply: SystemRecordsReply
): SystemRecordsReply {
  if (reply.status !== 'records' || request.kind !== 'run') return reply;
  let bytes = 0;
  const kept = reply.records.findIndex((record) => {
    bytes += Buffer.byteLength(JSON.stringify(record)) + 1;
    return bytes > PAGE_BYTES;
  });
  if (kept < 0) return reply;
  const offset = Number(request.input['cursor'] ?? 0) + Math.max(kept, 1);
  return { ...reply, records: reply.records.slice(0, Math.max(kept, 1)), cursor: String(offset) };
}

/**
 * macOS keeps calendars, reminders and contacts in stores that the bundled helper reads and writes.
 * Windows and Linux offer desktop applications no such store, so a filled-in event or card opens in
 * the person's own application, where they save it.
 */
export function createSystemRecords(options: {
  platform: string;
  /** The bundled helper. A caller never supplies it. */
  executable: string;
  temporary: string;
  /** Resolves to an error text, or to an empty string. */
  open(path: string): Promise<string>;
}): SystemRecordsHost & { dispose(): void } {
  const children = new Set<ChildProcess>();
  const folders = new Set<string>();
  let closed = false;
  const dispose = () => {
    closed = true;
    for (const child of children) child.kill('SIGKILL');
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  };
  const helped = options.platform === 'darwin';

  const help = (request: SystemRecordsRequest) =>
    new Promise<SystemRecordsReply>((resolve, reject) => {
      const child = execFile(
        options.executable,
        [],
        {
          timeout: request.kind === 'request' ? 180_000 : 30_000,
          maxBuffer: 8 * 1024 * 1024,
          encoding: 'utf8'
        },
        (error, stdout) => {
          try {
            if (error) throw error;
            resolve(fitPage(request, parseSystemRecordsReply(request, JSON.parse(stdout))));
          } catch {
            // The helper can stop after the system stored a change.
            if (request.kind === 'run' && isSystemRecordWrite(request.action))
              resolve({ status: 'refused', reason: 'unverified' });
            else reject(new Error('system_records_failed'));
          }
        }
      );
      children.add(child);
      child.once('close', () => children.delete(child));
      child.stdin?.on('error', () => {});
      child.stdin?.end(JSON.stringify(request));
    });

  async function hand(name: string, content: string): Promise<SystemRecordsReply> {
    const folder = await mkdtemp(join(options.temporary, 'keeco-record-'));
    try {
      if (closed) throw new Error('system_records_closed');
      const path = join(folder, name);
      await writeFile(path, content, { mode: 0o600 });
      if (closed) throw new Error('system_records_closed');
      if (await options.open(path)) return { status: 'refused', reason: 'unavailable' };
      // The receiving application may not have read the file yet.
      if (!closed) folders.add(folder);
      return { status: 'opened' };
    } finally {
      if (!folders.has(folder)) rmSync(folder, { recursive: true, force: true });
    }
  }

  // One operation at a time. A permission prompt does not hold up the others.
  let queue: Promise<unknown> = Promise.resolve();
  const prompts = new Map<SystemRecordDomain, Promise<SystemRecordsReply>>();
  const offered: readonly SystemRecordAction[] = helped
    ? existsSync(options.executable)
      ? actions.filter((action) => !action.endsWith('.open'))
      : []
    : options.platform === 'win32' || options.platform === 'linux'
      ? ['events.open', 'contacts.open']
      : [];

  return {
    actions: offered,
    dispose,
    async run(request) {
      if (closed) throw new Error('system_records_closed');
      if (request.kind === 'run') {
        const { action, input } = request;
        if (!offered.includes(action)) return { status: 'refused', reason: 'unavailable' };
        const work = () => {
          if (closed) throw new Error('system_records_closed');
          if (action === 'events.open') {
            if (!request.eventUid) throw new Error('system_event_uid_required');
            return hand(
              'event.ics',
              eventFile(input as SystemRecordInput<'events.open'>, {
                uid: request.eventUid,
                now: new Date()
              })
            );
          }
          if (action === 'contacts.open')
            return hand('contact.vcf', contactFile(input as SystemRecordInput<'contacts.open'>));
          return help(request);
        };
        const result = queue.then(work);
        queue = result.catch(() => {});
        return result;
      }
      if (!helped || !offered.length) return { status: 'access', access: 'unavailable' };
      if (request.kind === 'access') return help(request);
      const pending =
        prompts.get(request.domain) ?? help(request).finally(() => prompts.delete(request.domain));
      prompts.set(request.domain, pending);
      return pending;
    }
  };
}
