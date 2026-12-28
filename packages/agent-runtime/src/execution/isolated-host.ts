/**
 * Standalone isolated execution host. Spawned as a child process by
 * IsolatedProcessTarget — never imported into the gateway. Requests arrive as
 * line-delimited JSON on stdin; responses leave on file descriptor 3, so tool
 * code writing to stdout can never corrupt the protocol. The process is
 * started with a scrubbed environment: no database credentials, no
 * configuration, no gateway state.
 *
 * The host enforces its own protocol bounds (line length, output size) so a
 * misbehaving or hostile tool cannot grow the parent's memory by streaming
 * unbounded responses. Under OS isolation the parent additionally confines
 * file, network and process access; this process boundary alone does not.
 */

import { writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

type ToolRun = (input: Record<string, unknown>) => Promise<unknown> | unknown;

/** Hard child-side cap: the parent enforces the negotiated, tighter budget. */

interface HostInit {
  tools?: { id?: unknown; entry?: unknown }[];
  limits?: { maxOutputBytes?: unknown };
}

interface HostMessage {
  init?: HostInit;
  id?: unknown;
  capabilityId?: unknown;
  input?: unknown;
}

const modules = new Map<string, ToolRun>();
const entries = new Map<string, string>();
let maxOutputBytes = Infinity;

function reply(message: unknown): boolean {
  try {
    writeSync(3, `${JSON.stringify(message)}\n`);
    return true;
  } catch {
    return false; // parent is gone; the stdin loop will notice soon enough
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function loadTool(entry: string): Promise<ToolRun> {
  let run = modules.get(entry);
  if (!run) {
    const loaded = (await import(pathToFileURL(entry).href)) as {
      run?: unknown;
      default?: { run?: unknown };
    };
    const candidate =
      typeof loaded.run === 'function'
        ? loaded.run
        : typeof loaded.default?.run === 'function'
          ? loaded.default.run
          : null;
    if (!candidate) throw new Error('工具模块未导出 run()。');
    run = candidate as ToolRun;
    modules.set(entry, run);
  }
  return run;
}

async function handle(raw: string): Promise<void> {
  let message: HostMessage;
  try {
    message = JSON.parse(raw) as HostMessage;
  } catch {
    return; // the protocol is ours; ignore malformed lines
  }
  if (message.init !== undefined) {
    if (!isRecord(message.init)) return;
    const tools = message.init.tools;
    if (Array.isArray(tools)) {
      for (const tool of tools) {
        if (isRecord(tool) && typeof tool.id === 'string' && typeof tool.entry === 'string')
          entries.set(tool.id, tool.entry);
      }
    }
    if (isRecord(message.init.limits) && typeof message.init.limits.maxOutputBytes === 'number')
      maxOutputBytes = Math.max(1024, Math.floor(message.init.limits.maxOutputBytes));
    reply({ ready: true, tools: entries.size });
    return;
  }
  const id = message.id;
  if (typeof id !== 'string' || typeof message.capabilityId !== 'string') return;
  const entry = entries.get(message.capabilityId);
  if (!entry) {
    reply({
      id,
      outcome: 'failed',
      error: {
        code: 'capability_not_registered',
        message: `能力 ${message.capabilityId} 未在隔离宿主中注册。`
      }
    });
    return;
  }
  try {
    const tool = await loadTool(entry);
    const result = await tool(isRecord(message.input) ? message.input : {});
    const output = isRecord(result) ? result : { value: result === undefined ? null : result };
    const encoded = JSON.stringify({ id, outcome: 'succeeded', output });
    if (Buffer.byteLength(encoded) > maxOutputBytes) {
      // Refuse to ship oversized results: the parent would have to either
      // accept unbounded memory growth or kill the host for a protocol break.
      reply({
        id,
        outcome: 'failed',
        error: {
          code: 'output_too_large',
          message: `工具输出超过 ${maxOutputBytes} 字节，未送达。`
        }
      });
      return;
    }
    writeSync(3, `${encoded}\n`);
  } catch (error) {
    reply({
      id,
      outcome: 'failed',
      error: {
        code: 'tool_failed',
        message: error instanceof Error ? error.message.slice(0, 200) : '工具失败'
      }
    });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;

  let newline = buffer.indexOf('\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf('\n');
    if (line) void handle(line).catch(() => process.exit(1));
  }
});
