import type { OwnedStdioProcess } from '@keeco/agent-runtime';

export const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export class DesktopResourceDenied extends Error {}

/** Bounded transport for the two explicitly negotiated protocols. No raw peer
 * diagnostic (which may contain credentials) crosses this adapter. */
export class DesktopAgentRpc {
  private end!: () => void;
  readonly ended = new Promise<void>((resolve) => {
    this.end = resolve;
  });
  private sequence = 0;
  private buffer = Buffer.alloc(0);
  private failed = false;
  private pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }
  >();
  readonly notifications = new Set<(method: string, params: Record<string, unknown>) => void>();
  constructor(
    private process: Pick<OwnedStdioProcess, 'stdin' | 'stdout' | 'wait'>,
    private jsonrpc: boolean,
    private respond: (method: string, params: Record<string, unknown>) => unknown = () => undefined
  ) {
    process.stdout.on('data', (chunk: Buffer) => this.consume(chunk));
    process.stdout.on('error', () => this.fail());
    process.stdin.on('error', () => this.fail());
    void process.wait().then(
      () => this.fail(),
      () => this.fail()
    );
  }
  notify(method: string, params: Record<string, unknown>) {
    if (!this.failed) this.write({ jsonrpc: '2.0', method, params });
  }
  private write(value: unknown) {
    this.process.stdin.write(`${JSON.stringify(value)}\n`);
  }
  private consume(chunk: Buffer) {
    if (this.failed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const end = this.buffer.indexOf(10);
      if (end < 0) break;
      if (end > 2 * 1024 * 1024) return this.fail();
      const line = this.buffer.subarray(0, end);
      this.buffer = this.buffer.subarray(end + 1);
      if (!line.toString().trim()) continue;
      try {
        const message = record(JSON.parse(line.toString('utf8')));
        if (typeof message.method === 'string') {
          if (message.id !== undefined) {
            void Promise.resolve()
              .then(() => this.respond(message.method as string, record(message.params)))
              .then((result) => {
                if (this.failed) return;
                this.write({
                  ...(this.jsonrpc ? { jsonrpc: '2.0' } : {}),
                  id: message.id,
                  ...(result === undefined
                    ? { error: { code: -32601, message: '不支持该宿主操作。' } }
                    : { result })
                });
              })
              .catch((error: unknown) => {
                if (error instanceof DesktopResourceDenied && !this.failed)
                  this.write({
                    jsonrpc: '2.0',
                    id: message.id,
                    error: { code: -32000, message: 'KeeCo 资源访问被拒绝。' }
                  });
                else this.fail();
              });
          } else
            for (const listener of this.notifications)
              listener(message.method, record(message.params));
        } else if (typeof message.id === 'number') {
          const pending = this.pending.get(message.id);
          if (!pending) continue;
          if (this.jsonrpc && message.jsonrpc !== '2.0') return this.fail();
          this.pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.error)
            pending.reject(
              Object.assign(new Error('external_agent_protocol_rejected'), {
                protocolCode: record(message.error).code
              })
            );
          else pending.resolve(message.result);
        }
        // WorkBuddy's documented dual-channel mode also emits stream-json.
        // It is never treated as A2A completion or as a host instruction.
      } catch {
        return this.fail();
      }
    }
    if (this.buffer.length > 2 * 1024 * 1024) this.fail();
  }
  request(method: string, params: unknown, timeoutMs = 15_000): Promise<unknown> {
    if (this.failed) return Promise.reject(new Error('external_agent_protocol_closed'));
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('external_agent_protocol_timeout'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ ...(this.jsonrpc ? { jsonrpc: '2.0' } : {}), id, method, params });
    });
  }
  fail() {
    this.failed = true;
    this.end();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('external_agent_protocol_closed'));
    }
    this.pending.clear();
    this.notifications.clear();
    this.buffer = Buffer.alloc(0);
  }
}
