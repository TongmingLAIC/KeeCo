import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { spawnProtocolProcess } from '@keeco/agent-runtime';

export type RpcObject = Record<string, unknown>;
export function object(value: unknown): RpcObject {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('external_agent_invalid_message');
  return value as RpcObject;
}
export function textField(value: unknown): string {
  if (typeof value !== 'string' || !value.length) throw new Error('external_agent_invalid_field');
  return value;
}

/** JSONL transport. Request ids are connection-local protocol counters, not entity ids. */
export class AgentRpc {
  private sequence = 0;
  private buffer = Buffer.alloc(0);
  private failure: Error | null = null;
  private readonly pending = new Map<
    number,
    { resolve(value: RpcObject): void; reject(error: Error): void; timer: NodeJS.Timeout }
  >();
  private readonly listeners = new Set<(method: string, params: RpcObject) => void>();
  private readonly failureListeners = new Set<(error: Error) => void>();
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly owner: ReturnType<typeof spawnProtocolProcess>;
  private closing: Promise<void> | null = null;

  constructor(
    input: { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv },
    private readonly requestTimeoutMs = 15_000,
    private readonly maxLineBytes = 2 * 1024 * 1024
  ) {
    this.owner = spawnProtocolProcess(input);
    this.child = this.owner.child;
    this.child.on('error', () => this.fail(new Error('external_agent_start_failed')));
    this.child.on('close', () => this.fail(new Error('external_agent_disconnected')));
    // Drain diagnostics without retaining credentials or arbitrary runtime log text.
    this.child.stderr.resume();
    this.child.stdin.on('error', () => this.fail(new Error('external_agent_write_failed')));
    this.child.stdout.on('data', (chunk: Buffer) => {
      if (this.failure) return;
      this.buffer = Buffer.concat([this.buffer, chunk]);
      let newline: number;
      while ((newline = this.buffer.indexOf(10)) >= 0) {
        const line = this.buffer.subarray(0, newline);
        this.buffer = this.buffer.subarray(newline + 1);
        if (line.length > this.maxLineBytes) {
          this.fail(new Error('external_agent_message_limit'));
          return;
        }
        if (!line.length) continue;
        try {
          this.receive(object(JSON.parse(line.toString('utf8'))));
        } catch {
          this.fail(new Error('external_agent_protocol_error'));
          return;
        }
      }
      if (this.buffer.length > this.maxLineBytes)
        this.fail(new Error('external_agent_message_limit'));
    });
  }

  private receive(message: RpcObject): void {
    if (typeof message.method === 'string') {
      if (message.id !== undefined) {
        // Privilege escalation is never automatically approved. Other server
        // requests (including dynamic tools) are explicitly unsupported.
        const approval =
          message.method === 'item/commandExecution/requestApproval' ||
          message.method === 'item/fileChange/requestApproval';
        this.write(
          approval
            ? { id: message.id, result: { decision: 'decline' } }
            : { id: message.id, error: { code: -32601, message: '不支持的客户端请求' } }
        );
        return;
      }
      const params = object(message.params ?? {});
      for (const listener of this.listeners) listener(message.method, params);
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      // Classify protocol failures without exposing peer diagnostics or credentials.
      const description = String(object(message.error).message ?? '').toLowerCase();
      const categories = [
        'experimental',
        'permission',
        'denied',
        'sandbox',
        'mcp',
        'config',
        'not found',
        'thread',
        'invalid',
        'unsupported',
        'unknown field',
        'missing field',
        'io error',
        'operation not permitted',
        'paginate',
        'read-only',
        'access',
        'failed to spawn'
      ];
      const matched = categories
        .filter((category) => description.includes(category))
        .map((category) => category.replaceAll(/[^a-z]/g, '_'));
      pending.reject(
        new Error(`external_agent_request_rejected${matched.length ? '_' + matched.join('_') : ''}`)
      );
    } else pending.resolve(object(message.result ?? {}));
  }

  private write(message: RpcObject): void {
    if (this.failure) throw this.failure;
    const line = JSON.stringify(message) + '\n';
    if (Buffer.byteLength(line) > this.maxLineBytes)
      throw new Error('external_agent_message_limit');
    // Bound the writable queue as well as incoming frames.
    if (this.child.stdin.writableLength + Buffer.byteLength(line) > this.maxLineBytes * 2)
      throw new Error('external_agent_write_limit');
    this.child.stdin.write(line);
  }

  request(method: string, params: RpcObject): Promise<RpcObject> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending.size >= 64) return Promise.reject(new Error('external_agent_request_limit'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('external_agent_request_timeout'));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method: string, params?: RpcObject): void {
    this.write({ method, ...(params ? { params } : {}) });
  }
  subscribe(listener: (method: string, params: RpcObject) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  onFailure(listener: (error: Error) => void): () => void {
    if (this.failure) listener(this.failure);
    else this.failureListeners.add(listener);
    return () => {
      this.failureListeners.delete(listener);
    };
  }
  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    for (const listener of this.failureListeners) listener(error);
    this.failureListeners.clear();
  }
  close(): Promise<void> {
    return (this.closing ??= this.closeOwned());
  }
  private async closeOwned(): Promise<void> {
    this.fail(new Error('external_agent_connection_closed'));
    const result = await this.owner.close();
    if (!result.released)
      throw Object.assign(new Error('external_agent_cleanup_unconfirmed'), {
        code: 'EXTERNAL_UNKNOWN'
      });
    // Containment inspection cannot prove release of processes that escaped
    // the owned group. No arbitrary external process is inspected or killed.
  }
}
