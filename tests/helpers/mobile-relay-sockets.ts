import { WebSocket, createWebSocketStream } from 'ws';
import type { TrustedSocketFacility } from '../../apps/mobile/src/trusted-socket.js';

/** In-process bridge: native socket facility semantics over a real ws server.
 * Frames cross as text (JSON control) or base64 binary, as on the device. */
export function nativeSockets() {
  const adopted = new Set<number>();
  const extraPolls: number[] = [];
  const opened: Array<{ protocols: string[]; headers: Record<string, string> }> = [];
  let sequence = 0;
  let disconnectOnWrite = false;
  const jobs = new Map<
    number,
    {
      socket: WebSocket;
      events: Array<Record<string, unknown>>;
      writes: Map<number, () => void>;
      terminal: boolean;
    }
  >();
  const facility: TrustedSocketFacility = {
    call(operation, json) {
      const payload = JSON.parse(json) as Record<string, unknown>;
      if (operation === 'open') {
        const id = ++sequence;
        const url = String(payload['url']);
        const socket = new WebSocket(url, (payload['protocols'] as string[]) ?? [], {
          headers: (payload['headers'] as Record<string, string>) ?? {}
        });
        opened.push({
          protocols: (payload['protocols'] as string[]) ?? [],
          headers: (payload['headers'] as Record<string, string>) ?? {}
        });
        const job = {
          socket,
          events: [] as Array<Record<string, unknown>>,
          writes: new Map(),
          terminal: false
        };
        jobs.set(id, job);
        socket.on('open', () => job.events.push({ kind: 'ready', protocol: socket.protocol }));
        socket.on('message', (data, binary) =>
          job.events.push({
            kind: 'message',
            binary,
            data: binary ? Buffer.from(data as Buffer).toString('base64') : data.toString()
          })
        );
        socket.on('close', () => {
          job.events.push({ kind: 'closed' });
          job.terminal = true;
        });
        socket.on('error', () => job.events.push({ kind: 'error', code: 'network' }));
        return JSON.stringify({ value: id });
      }
      const id = Number(payload['id']);
      const job = jobs.get(id);
      if (operation === 'close') {
        jobs.delete(id);
        job?.socket.close();
        return JSON.stringify({ value: null });
      }
      if (!job) return JSON.stringify({ error: 'closed' });
      if (operation === 'poll') {
        if (adopted.has(id)) extraPolls.push(id);
        for (const acknowledge of job.writes.values()) acknowledge();
        job.writes.clear();
        const drained = job.events.splice(0, 16);
        if (job.terminal && !job.events.length) jobs.delete(id);
        return JSON.stringify({ value: drained });
      }
      if (operation === 'send') {
        if (disconnectOnWrite) {
          disconnectOnWrite = false;
          job.socket.terminate();
          return JSON.stringify({ value: null });
        }
        const writeId = Number(payload['writeId']);
        const binary = payload['binary'] === true;
        const data = String(payload['data']);
        job.socket.send(binary ? Buffer.from(data, 'base64') : data);
        job.writes.set(writeId, () => job.events.push({ kind: 'written', writeId }));
        return JSON.stringify({ value: null });
      }
      return JSON.stringify({ error: 'invalid' });
    }
  };
  return {
    facility,
    opened,
    extraPolls,
    loseNetworkOnNextWrite() {
      disconnectOnWrite = true;
    },
    channel(id: number) {
      const job = jobs.get(id);
      if (!job || adopted.has(id) || !job.socket.url.includes('/device-relay/channel/'))
        throw new Error('invalid_channel');
      adopted.add(id);
      job.socket.removeAllListeners('message');
      return createWebSocketStream(job.socket, { highWaterMark: 32768 });
    }
  };
}
