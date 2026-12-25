import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import type { RunRecord } from '@keeco/agent-runtime';
import { normalizeProjectSourcePaths } from '@keeco/contracts';
import { projectProcessNativeTools } from '../packages/plugins/src/modules/project-files/tools.js';
import { commandDiagnostics } from '../packages/plugins/dist/modules/project-files/command-diagnostics.js';
import { initialRunResultView } from '../packages/execution-plane/src/tool-result-preview.js';
import { createProjectProcessToolsAccess } from '../packages/execution-plane/src/project-process-tools.js';
import {
  OutputCollector,
  WORKSPACE_IGNORED_ENTRIES,
  buildCommandEnv,
  parseGitStatus,
  projectWorkspaceDirectory,
  validStagePaths,
  validateCommandArgv
} from '@keeco/execution-plane';

describe('project process helpers', () => {
  it('keeps failures and only executed source locations in a bounded command preview', () => {
    const snapshot = {
      version: 'code-tree-v2' as const,
      digest: 'digest',
      directories: ['client'],
      excluded: [],
      files: ['client/main.ts', 'lib.ts'].map((path) => ({
        path,
        version: 3,
        digest: 'file',
        mode: 0o644,
        bytes: Buffer.from('one\ntwo\nthree')
      }))
    };
    const text = [
      'noise\n'.repeat(10_000),
      'main.ts(2,4): error TS2345: argument type mismatch',
      '  at convert (file:///workspace/lib.ts:3:2)',
      '  at unsafe (/outside/client/main.ts:1:1)',
      '  at missing (/workspace/other.ts:1:1)',
      '  at escape (../../lib.ts:1:1)',
      'actual: 132, expected: 131'
    ].join('\n');
    const result = {
      exitCode: 1,
      timedOut: false,
      canceled: false,
      signal: null,
      durationMs: 1,
      image: 'test',
      stderr: { text, totalBytes: 24000, truncated: true },
      stdout: { text: '', totalBytes: 0, truncated: false }
    };
    const diagnostics = commandDiagnostics(result, snapshot, 'client');
    const receipt = {
      id: 'execution',
      status: 'completed',
      sourceSnapshotVersion: snapshot.version,
      sourcePaths: ['lib.ts', 'client'],
      sourceCurrent: true,
      result,
      diagnostics
    };
    const view = initialRunResultView(
      'project.process.run',
      'case',
      receipt,
      JSON.stringify(receipt)
    )!;
    expect(Buffer.byteLength(view)).toBeLessThan(4096);
    expect(JSON.parse(view)).toMatchObject({
      sourcePaths: receipt.sourcePaths,
      sourceCurrent: true,
      result: { exitCode: 1, stderr: { truncated: true, totalBytes: 24000 } },
      diagnostics: {
        kind: 'command',
        locations: [
          { path: 'client/main.ts', line: 2, column: 4, version: 3 },
          { path: 'lib.ts', line: 3, column: 2, version: 3 }
        ],
        excerpts: [expect.stringContaining('error TS2345'), 'actual: 132, expected: 131']
      },
      historicalEvidence: { read: { tool: 'agent.result', callId: 'tool:case', part: 'result' } }
    });
    expect(receipt.result.stderr.text).toBe(text);
    const review = (executions: (typeof receipt)[]) => {
      const page = { executions, nextCursor: 'older' };
      return JSON.parse(
        initialRunResultView('project.process.review', 'review', page, JSON.stringify(page))!
      );
    };
    expect(review([receipt]).executions[0].diagnostics).toEqual(diagnostics);
    const page = review([receipt, { ...receipt, id: 'prior', sourceCurrent: false }]);
    expect(page).toMatchObject({
      nextCursor: 'older',
      executions: [
        { id: receipt.id, scoped: true, result: { exitCode: 1, outputTruncated: true } },
        { id: 'prior', sourceCurrent: false }
      ]
    });
    expect(JSON.stringify(page)).not.toContain('noise');
    expect(commandDiagnostics({ ...result, timedOut: true }, snapshot, 'client')?.kind).toBe(
      'timeout'
    );
    const fingerprint = (id: string, value: number) =>
      commandDiagnostics(
        {
          ...result,
          stderr: {
            ...result.stderr,
            text: `✖ convert (${id}ms)\nError: expected ${value}\n at convert (/tmp/keeco-native-snapshot-${id}/work/lib.ts:3:2)`
          }
        },
        snapshot,
        'client'
      )?.failureKey;
    expect(fingerprint('1', 131)).toBeTruthy();
    expect(fingerprint('1', 131)).toBe(fingerprint('2', 131));
    expect(fingerprint('1', 131)).not.toBe(fingerprint('2', 132));
  });

  it('passes explicit source paths unchanged and rejects unsupported hosts before execution', async () => {
    const run = vi.fn(async () => ({}));
    const tool = projectProcessNativeTools(() => ({ projectProcess: { run } })).find(
      (item) => item.id === 'project.process.run'
    )!;
    const session = {
      id: 'run',
      input: {
        principal: { tenantId: 'tenant', subject: { kind: 'user', id: 'owner' } },
        sessionContext: { sessionId: 'session' }
      }
    } as RunRecord;
    const input = { command: ['node', '--test'], cwd: 'src' };
    for (const sourcePaths of [
      [],
      Array(101).fill('src'),
      ['../src'],
      ['/workspace'],
      ['C:/repo'],
      ['src/**/*.ts'],
      ['src/a?'],
      ['src/[ab]'],
      ['src/{a,b}']
    ])
      expect(tool.schema.safeParse({ ...input, sourcePaths }).success).toBe(false);
    const sourcePaths = ['src/测试', 'src-2', 'src', 'src/测试', 'config.json'];
    const verifyBehavior = 'Ignore nested hidden directories';
    expect(tool.schema.safeParse({ ...input, verifyBehavior: ' ' }).success).toBe(false);
    expect(normalizeProjectSourcePaths(sourcePaths)).toEqual(['config.json', 'src', 'src-2']);
    await tool.run(input, session, undefined, { callId: 'full' });
    await tool.run({ ...input, sourcePaths, verifyBehavior }, session, undefined, {
      callId: 'scoped'
    });
    const trusted = {
      actor: { tenantId: 'tenant', userId: 'owner' },
      sessionId: 'session',
      runId: 'run'
    };
    expect(run.mock.calls).toStrictEqual([
      [{ ...trusted, ...input, callId: 'full' }],
      [{ ...trusted, ...input, sourcePaths, verifyBehavior, callId: 'scoped' }]
    ]);
    const executeCommand = vi.fn();
    const managed = createProjectProcessToolsAccess({ executeCommand } as never);
    await expect(
      managed.run({ ...trusted, ...input, verifyBehavior, callId: 'probe' })
    ).rejects.toThrow('project_behavior_check_unsupported');
    await expect(
      managed.run({ ...trusted, ...input, sourcePaths, callId: 'managed' })
    ).rejects.toMatchObject({
      code: 'DISPATCH_REFUSED',
      message: expect.stringContaining('project_source_paths_unsupported')
    });
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it('rejects absolute and escaping working directories at the native tool boundary', () => {
    const tool = projectProcessNativeTools(() => null).find(
      (item) => item.id === 'project.process.run'
    )!;
    const command = ['node', '--test', 'ranges.test.mjs'];
    expect(tool.schema.safeParse({ command }).success).toBe(true);
    expect(tool.schema.safeParse({ command, cwd: 'src/测试' }).success).toBe(true);
    for (const cwd of [
      '/workspace',
      '/workspace/src',
      '.',
      '..',
      '../src',
      'src/../secret',
      'C:\\repo',
      'src//test'
    ])
      expect(tool.schema.safeParse({ command, cwd }).success, cwd).toBe(false);
  });
  it('preserves every byte at the head/tail boundary and bounds a single large chunk', () => {
    const collector = new OutputCollector(4, 4);
    collector.push(Buffer.from('abcd'));
    collector.push(Buffer.from('ef'));
    expect(collector.finish()).toEqual({ text: 'abcdef', totalBytes: 6, truncated: false });
    const huge = new OutputCollector(4, 4);
    huge.push(Buffer.from('abcdefghijkl'));
    expect(huge.finish()).toEqual({
      text: 'abcd\n…[输出超出上限，已截断中间 4 字节]…\nijkl',
      totalBytes: 12,
      truncated: true
    });
    const splitUnicode = new OutputCollector(2, 4);
    splitUnicode.push(Buffer.from('中文'));
    expect(splitUnicode.finish().text).toBe('中文');
    const truncatedUnicode = new OutputCollector(4, 4);
    truncatedUnicode.push(Buffer.from('中中中中中'));
    const cutUnicode = truncatedUnicode.finish();
    expect(cutUnicode.truncated).toBe(true);
    expect(cutUnicode.text).toBe('中\n…[输出超出上限，已截断中间 9 字节]…\n中');
    expect(cutUnicode.text).not.toContain('\uFFFD');
  });
  it('keeps real multibyte child output intact at the truncation boundary', async () => {
    const collector = new OutputCollector(4801, 1201);
    const segment = await new Promise<{ text: string; truncated: boolean }>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', "process.stdout.write('中'.repeat(3000))"], {
        stdio: ['ignore', 'pipe', 'pipe']
      });
      child.stdout.on('data', (chunk: Buffer) => collector.push(chunk));
      child.stderr.resume();
      child.on('error', reject);
      child.on('close', () => resolve(collector.finish()));
    });
    expect(segment.truncated).toBe(true);
    expect(segment.text).not.toContain('\uFFFD');
    expect(segment.text.startsWith('中')).toBe(true);
    expect(segment.text.endsWith('中')).toBe(true);
  });
  it('accepts only argv arrays of bounded non-empty strings', () => {
    expect(validateCommandArgv(['node', 'index.js'])).toEqual({
      ok: true,
      argv: ['node', 'index.js']
    });
    expect(validateCommandArgv([]).ok).toBe(false);
    expect(validateCommandArgv('npm install').ok).toBe(false);
    expect(validateCommandArgv(['']).ok).toBe(false);
    expect(validateCommandArgv(['ok', 'has\0nul']).ok).toBe(false);
    expect(validateCommandArgv(new Array(65).fill('x')).ok).toBe(false);
    expect(validateCommandArgv(['x'.repeat(2_001)]).ok).toBe(false);
  });

  it('whitelists the environment: no other process env leaks in', () => {
    process.env.__KEECO_TEST_SECRET = 'leak-me';
    try {
      const env = buildCommandEnv('/ws/home', '/ws/tmp');
      expect(env.PATH).toBeTruthy();
      expect(env.HOME).toBe('/ws/home');
      expect(env.TMPDIR).toBe('/ws/tmp');
      expect(env.LANG).toBe('C.UTF-8');
      expect(env.KEECO_WORKSPACE).toBe('1');
      expect(env.GIT_CONFIG_VALUE_0).toBe('/workspace');
      expect(Object.keys(env)).not.toContain('__KEECO_TEST_SECRET');
    } finally {
      delete process.env.__KEECO_TEST_SECRET;
    }
  });

  it('captures head and tail honestly with truncation counts', () => {
    const small = new OutputCollector(64, 16);
    small.push(Buffer.from('hello '));
    small.push(Buffer.from('world'));
    const whole = small.finish();
    expect(whole).toMatchObject({ text: 'hello world', totalBytes: 11, truncated: false });

    const bounded = new OutputCollector(8, 4);
    for (const chunk of ['aaaa', 'bbbb', 'cccc', 'dddd', 'eeee']) bounded.push(Buffer.from(chunk));
    const cut = bounded.finish();
    expect(cut.truncated).toBe(true);
    expect(cut.totalBytes).toBe(20);
    expect(cut.text.startsWith('aaaabbbb')).toBe(true);
    expect(cut.text.endsWith('eeee')).toBe(true);
    expect(cut.text).toContain('截断');
  });

  it('parses porcelain status into bounded facts', () => {
    const parsed = parseGitStatus('## main...origin/main\n M src/a.ts\n?? b.ts\n');
    expect(parsed.branch).toBe('main');
    expect(parsed.dirtyFiles).toBe(2);
    expect(parsed.entries).toEqual([' M src/a.ts', '?? b.ts']);
    expect(parseGitStatus('## HEAD (no branch)\n').branch).toBeNull();
    expect(parseGitStatus('').dirtyFiles).toBe(0);
  });

  it('resolves workspace directories from id segments and rejects escapes', () => {
    const resolved = projectWorkspaceDirectory(
      '/ws',
      '018fabc1-0000-7000-8000-000000000000',
      '018fabc2-0000-7000-8000-000000000001'
    );
    expect(resolved.startsWith('/ws' + '/')).toBe(true);
    expect(() => projectWorkspaceDirectory('/ws', '../escape', 'x')).toThrow(
      /project_workspace_invalid_segment/
    );
  });

  it('accepts only explicit bounded stage paths', () => {
    expect(validStagePaths(['src', 'src/app.ts'])).toEqual(['src', 'src/app.ts']);
    expect(validStagePaths([])).toBeNull();
    expect(validStagePaths(['.'])).toBeNull();
    expect(validStagePaths(['..'])).toBeNull();
    expect(validStagePaths(['ok', 'bad\\path'])).toBeNull();
    expect(validStagePaths(new Array(101).fill('src'))).toBeNull();
  });

  it('keeps build artifacts out of sync-back', () => {
    expect(WORKSPACE_IGNORED_ENTRIES.has('node_modules')).toBe(true);
    expect(WORKSPACE_IGNORED_ENTRIES.has('dist')).toBe(true);
    expect(WORKSPACE_IGNORED_ENTRIES.has('src')).toBe(false);
  });
});
