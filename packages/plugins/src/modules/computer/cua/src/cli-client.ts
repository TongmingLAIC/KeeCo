import { newEntityId } from '@keeco/ids';
/**
 * Cua Driver CLI transport (WP08 minimal vertical, 2026-10-16).
 *
 * The pinned cua-driver binary (0.34.1, digest-verified against
 * scripts/interaction/driver-manifest.json) exposes a stable operator CLI:
 *
 *   cua-driver call <tool> '<args-json>' --json
 *
 * Exit codes are the contract: 0 = tool result (JSON on stdout), 75 =
 * `permissions_pending` (the macOS TCC gate refused BEFORE any action —
 * the daemon's own honest refusal), 1 = tool error, anything else =
 * daemon/transport failure. The private Unix-socket worker protocol and the
 * FFI SDK stay out of this slice on purpose: the CLI is the only
 * documented, version-stable surface, and each call is a short-lived child
 * process so a hung tool can never wedge the API process.
 *
 * The binary path and version arrive from operator config through the
 * composition root — never from a model or client payload (§8 trusted
 * resource discipline).
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Driver CLI exit codes observed on 0.34.1 (documented in `strings`: "call
 *  and direct tool invocations exit with the daemon's result code (1 on a
 *  tool error)"; 75 is the permissions gate). */
export const CUA_EXIT_OK = 0;
export const CUA_EXIT_TOOL_ERROR = 1;
export const CUA_EXIT_PERMISSIONS_PENDING = 75;

/** stdout budget: tool results are JSON without inline images (screenshots
 *  flow through screenshot_out_file), so a few MB is already pathological. */
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;

export type CuaCallFailure =
  | { ok: false; kind: 'permission_pending'; message: string }
  | { ok: false; kind: 'tool_error'; message: string }
  | { ok: false; kind: 'transport'; message: string };

export type CuaCallResult = { ok: true; json: unknown } | CuaCallFailure;

export interface CuaDriverCliDeps {
  /** Absolute path to the pinned, digest-verified cua-driver binary. */
  readonly binaryPath: string;
  readonly socketPath?: string;
  /** Per-call wall budget (default 60s — mirrors the tool deadline ceiling). */
  readonly timeoutMs?: number;
}

function lastMeaningfulLine(text: string): string {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('✨'));
  return lines.length === 0 ? '' : (lines[lines.length - 1] ?? '').slice(0, 400);
}

/**
 * The CLI prints human banners (update notices) before machine output. With
 * --json the machine payload is the last top-level JSON object on stdout;
 * extract exactly that, never the banners.
 */
export function extractJsonPayload(stdout: string): unknown | undefined {
  const trimmed = stdout.trim();
  if (trimmed === '') return undefined;
  const direct = tryParse(trimmed);
  if (direct !== undefined) return direct;
  // Otherwise scan for the last line that starts a JSON object and parse
  // from there to the end — banners never contain balanced objects.
  let start = -1;
  for (let index = trimmed.length - 1; index >= 0; index -= 1) {
    const ch = trimmed[index];
    if (ch === '{') {
      const candidate = tryParse(trimmed.slice(index));
      if (candidate !== undefined) return candidate;
      start = index;
    }
    if (ch === '\n' && start !== -1) break;
  }
  return undefined;
}

function tryParse(text: string): unknown | undefined {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export class CuaDriverCliClient {
  private readonly binaryPath: string;
  private readonly timeoutMs: number;
  private readonly socketPath: string | undefined;
  private readonly session = newEntityId();

  constructor(deps: CuaDriverCliDeps) {
    this.binaryPath = deps.binaryPath;
    this.socketPath = deps.socketPath;
    this.timeoutMs = deps.timeoutMs ?? 60_000;
  }

  /** Invoke one driver tool. Never throws — every failure is a value. */
  call(tool: string, args: Record<string, unknown>): Promise<CuaCallResult> {
    return new Promise<CuaCallResult>((resolve) => {
      execFile(
        this.binaryPath,
        [
          'call',
          tool,
          JSON.stringify({ session: this.session, ...args }),
          '--json',
          ...(this.socketPath ? ['--embedded', '--socket', this.socketPath] : [])
        ],
        {
          timeout: this.timeoutMs,
          maxBuffer: MAX_STDOUT_BYTES,
          windowsHide: true
        },
        (error, stdout, stderr) => {
          const code =
            typeof error === 'object' && error !== null && 'code' in error
              ? Number((error as { code?: unknown }).code)
              : CUA_EXIT_OK;
          if (code === CUA_EXIT_OK && error === null) {
            const json = extractJsonPayload(String(stdout));
            resolve(json === undefined ? { ok: true, json: null } : { ok: true, json });
            return;
          }
          const structured = extractJsonPayload(String(stdout));
          const text =
            structured && typeof structured === 'object'
              ? JSON.stringify(structured).slice(0, 800)
              : lastMeaningfulLine(String(stdout || stderr));
          if (code === CUA_EXIT_PERMISSIONS_PENDING) {
            resolve({
              ok: false,
              kind: 'permission_pending',
              message: text || '驱动二进制文件尚未获得 macOS 辅助功能/屏幕录制权限'
            });
            return;
          }
          if (code === CUA_EXIT_TOOL_ERROR) {
            resolve({ ok: false, kind: 'tool_error', message: text || '驱动工具错误' });
            return;
          }
          resolve({
            ok: false,
            kind: 'transport',
            message: `驱动退出（${String(code)}）：${text || (error instanceof Error ? error.message : '传输失败')}`
          });
        }
      );
    });
  }

  /**
   * Fresh temp dir for one screenshot staging round: the provider passes
   * screenshot_out_file into the tool, reads the PNG, then removes the dir.
   * Images never ride stdout.
   */
  async stageDir(): Promise<string> {
    return mkdtemp(join(tmpdir(), 'keeco-cua-'));
  }

  async readStaged(path: string): Promise<Uint8Array> {
    return new Uint8Array(await readFile(path));
  }

  async dropStaged(dir: string): Promise<void> {
    await rm(dir, { recursive: true, force: true });
  }
}
