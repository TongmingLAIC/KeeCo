import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  caseFromRun,
  compileProject,
  hasIsolation,
  loadProject,
  projectTemplate,
  runCase,
  runCases,
  runOperation,
  writeProjectFiles,
  type ProjectFile
} from '@keeco/developer';

const encode = (text: string) => new TextEncoder().encode(text);
const files = (entries: Record<string, string>): ProjectFile[] =>
  Object.entries(entries).map(([path, text]) => ({ path, content: encode(text) }));
const manifest = (operations: string, network: string[] = []) => `kind: Plugin
metadata: { name: probe, title: 探测 }
spec:
  network: ${JSON.stringify(network)}
  operations:
${operations}`;
/** One operation `probe.run` with the given handler body, starting on line 3. */
const probe = (
  body: string,
  options: { effect?: string; network?: string[]; before?: string; output?: string } = {}
) =>
  files({
    'keeco.yaml': manifest(
      `    probe.run:
      description: 探测
      effect: ${options.effect ?? 'none'}
      input: { text?: string, url?: string }
      output: ${options.output ?? '{ value: string }'}`,
      options.network
    ),
    'index.ts': `${options.before ?? ''}
export default { kernel: true, inject: ['tools'], apply(ctx) { ctx.tools.bind('probe.run', async (input, call) => {
${body}
}); } };`
  });
const run = async (
  source: ProjectFile[],
  input: Record<string, unknown> = {},
  options: { allowed?: boolean; timeoutMs?: number; signal?: AbortSignal } = {}
) => {
  const { project, problems } = compileProject(source);
  expect(problems.filter(({ severity }) => severity === 'error')).toEqual([]);
  return runOperation(project!, 'probe.run', input, {
    files: source,
    allowed: () => options.allowed ?? false,
    timeoutMs: options.timeoutMs ?? 5_000,
    ...(options.signal ? { signal: options.signal } : {})
  });
};

describe('a project folder', () => {
  it('starts from a template that passes', () => {
    const { project, problems } = compileProject(projectTemplate({ name: 'my-tools' }));
    expect(problems).toEqual([]);
    expect(project).toMatchObject({
      packageName: 'my-tools',
      version: '0.1.0',
      operations: [
        {
          id: 'my-tools.hello',
          effect: 'none',
          input: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } }
        }
      ]
    });
    expect(project!.cases).toHaveLength(2);
    expect(project!.files.map(({ path }) => path)).not.toContain('tests/my-tools.yaml');
  });

  it('declares its skills from their files', () => {
    const { project, problems } = compileProject(
      files({
        'keeco.yaml': 'kind: Plugin\nmetadata: { name: writing }\n',
        'skills/weekly/SKILL.md':
          '---\nname: weekly\ndescription: 写周报\n---\n见[范例](examples/a.md)。'
      })
    );
    expect(project!.skills).toEqual([
      { name: 'weekly', description: '写周报', path: 'skills/weekly/SKILL.md' }
    ]);
    expect(problems).toMatchObject([{ severity: 'warning', code: 'skill_link_missing' }]);
  });

  it('does not fail skill compilation on markdown links containing unescaped percent signs', () => {
    const { project, problems } = compileProject(
      files({
        'keeco.yaml': 'kind: Plugin\nmetadata: { name: promo-helper }\n',
        'skills/promo/SKILL.md':
          '---\nname: promo\ndescription: 促销指南\n---\n' +
          '参考[活动页](https://example.com/?discount=50%)、' +
          '[绝对路径](/docs/100%_guide.md)、' +
          '[编码路径](examples/my%20guide.md)与' +
          '[缺失清单](examples/100%_missing.md)。',
        'skills/promo/examples/my guide.md': '# Guide\n'
      })
    );
    expect(project).not.toBeNull();
    expect(project!.skills).toEqual([
      { name: 'promo', description: '促销指南', path: 'skills/promo/SKILL.md' }
    ]);
    expect(problems).toMatchObject([
      {
        severity: 'warning',
        code: 'skill_link_missing',
        subject: 'examples/100%_missing.md',
        path: 'skills/promo/SKILL.md'
      }
    ]);
  });

  it.each([
    [
      'a type that does not exist',
      { 'keeco.yaml': manifest('    a.b:\n      description: x\n      input: { city: text }') },
      { code: 'schema_invalid', path: 'keeco.yaml', line: 8 }
    ],
    [
      'an unknown field',
      { 'keeco.yaml': manifest('    a.b:\n      description: x\n      effects: none') },
      { code: 'manifest_invalid', path: 'keeco.yaml', line: 8 }
    ],
    [
      'broken YAML',
      { 'keeco.yaml': 'kind: Plugin\nmetadata: { name: a\nspec: 1' },
      { code: 'manifest_syntax', path: 'keeco.yaml' }
    ],
    [
      'an address that is not a site',
      { 'keeco.yaml': manifest('    a.b: { description: x }', ['http://example.com']) },
      { code: 'network_invalid', path: 'keeco.yaml', line: 4 }
    ],
    [
      'broken TypeScript',
      {
        'keeco.yaml': manifest('    a.b: { description: x }'),
        'index.ts': 'const a = 1;\nlet b: = 2;'
      },
      { code: 'syntax', path: 'index.ts', line: 2, column: 8 }
    ],
    [
      'a missing file',
      {
        'keeco.yaml': manifest('    a.b: { description: x }'),
        'index.ts': "\nimport { x } from './gone';\nexport default x;"
      },
      { code: 'import_missing', path: 'index.ts', line: 2 }
    ],
    [
      'a package it did not install',
      {
        'keeco.yaml': manifest('    a.b: { description: x }'),
        'index.ts': "import x from 'left-pad';\nexport default x;"
      },
      { code: 'dependency_missing', subject: 'left-pad', line: 1 }
    ],
    [
      'a case without an expectation',
      {
        'keeco.yaml': manifest('    a.b: { description: x }'),
        'index.ts':
          "export default { kernel: true, apply(ctx) { ctx.tools.bind('a.b', () => 1); } };",
        'tests/a.yaml': '- name: x\n  operation: a.b\n'
      },
      { code: 'case_invalid', path: 'tests/a.yaml', line: 1 }
    ]
  ])('points at %s', (_name, entries, problem) => {
    expect(compileProject(files(entries as Record<string, string>)).problems).toContainEqual(
      expect.objectContaining({ severity: 'error', ...problem })
    );
  });
});

describe.runIf(hasIsolation())('running a project', () => {
  let origin = '';
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    if (request.url === '/away') {
      response.writeHead(302, { location: 'https://example.com/' }).end();
      return;
    }
    response.setHeader('content-type', 'application/json').end('{"rain":true}');
  });
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());

  it('returns the result with what the code printed', async () => {
    const result = await run(
      probe("console.log('收到', input.text);\nreturn { value: input.text!.toUpperCase() };"),
      { text: 'ok' }
    );
    expect(result).toMatchObject({
      ok: true,
      output: { value: 'OK' },
      logs: [{ level: 'info', text: '收到 ok' }]
    });
  });

  it('names the author’s line when the code throws', async () => {
    const source = probe('return helper(input.text);', {
      before: "import { helper } from './lib/helper';"
    });
    source.push({
      path: 'lib/helper.ts',
      content: encode(
        'type A = { b: string };\nexport function helper(text: string): A {\n  return JSON.parse(text);\n}'
      )
    });
    expect(await run(source, { text: '{' })).toMatchObject({
      ok: false,
      error: {
        stage: 'operation',
        path: 'lib/helper.ts',
        line: 3,
        excerpt: 'return JSON.parse(text);'
      }
    });
  });

  it('holds both sides to the contract', async () => {
    expect(await run(probe("return { value: '' };"), { text: 1 })).toMatchObject({
      error: { stage: 'input', issues: [{ field: 'text' }] }
    });
    expect(await run(probe('return { value: 1 };'))).toMatchObject({
      error: { stage: 'output', issues: [{ field: 'value' }], path: 'keeco.yaml', line: 6 }
    });
  });

  it('keeps the code away from the computer', async () => {
    const attempt = async (body: string, before = '') => {
      const result = await run(probe(body, { before }));
      return result.ok ? result.output : result.error!.message;
    };
    const [read, write, fork, socket] = await Promise.all([
      attempt(
        `return { value: readFileSync('${process.cwd()}/package.json', 'utf8') };`,
        "import { readFileSync } from 'node:fs';"
      ),
      attempt(
        `writeFileSync('${process.cwd()}/zz-probe-written', 'x'); return { value: 'written' };`,
        "import { writeFileSync } from 'node:fs';"
      ),
      attempt(
        "return { value: String(execFileSync('/bin/ls', ['/'])) };",
        "import { execFileSync } from 'node:child_process';"
      ),
      attempt(
        `return await new Promise((resolve, reject) => connect(${new URL(origin).port}, '127.0.0.1').on('connect', () => resolve({ value: 'connected' })).on('error', reject));`,
        "import { connect } from 'node:net';"
      )
    ]);
    for (const refused of [read, write, fork, socket])
      expect(refused).toMatch(/EPERM|EACCES|not permitted/);
  });

  it('hands the code no environment', async () => {
    process.env['KEECO_PROBE_SECRET'] = 'secret';
    const result = await run(probe('return { value: Object.keys(process.env).sort().join() };'));
    delete process.env['KEECO_PROBE_SECRET'];
    expect(String((result.output as { value: string }).value)).not.toContain('PROBE');
  });

  it('ends code that never returns, exits or grows without bound', async () => {
    expect(await run(probe('for (;;);'), {}, { timeoutMs: 500 })).toMatchObject({
      error: { stage: 'timeout' }
    });
    expect(await run(probe('process.exit(3);'))).toMatchObject({ error: { stage: 'operation' } });
    expect(
      await run(
        probe("setTimeout(() => { throw new Error('later'); });\nawait new Promise(() => {});")
      )
    ).toMatchObject({ error: { message: 'later', path: 'index.ts', line: 3 } });
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 300);
    expect(
      await run(probe('await new Promise(() => {});'), {}, { signal: cancel.signal })
    ).toMatchObject({ error: { stage: 'canceled' } });
  });

  it('reports a failing start with its line', async () => {
    const source = probe("return { value: '' };", { before: "throw new Error('配置缺失');" });
    expect(await run(source)).toMatchObject({
      error: { stage: 'start', message: '配置缺失', path: 'index.ts', line: 1 }
    });
  });

  it('sends only requests the project declares and the owner allows', async () => {
    const body = 'return { value: String((await (await fetch(input.url!)).json()).rain) };';
    const url = `${origin}/weather`;
    seen.length = 0;
    expect(await run(probe(body), { url }, { allowed: true })).toMatchObject({
      error: { message: expect.stringContaining('没有声明要访问') }
    });
    expect(await run(probe(body, { network: [origin] }), { url })).toMatchObject({
      error: { message: expect.stringContaining('还没有允许访问'), origin }
    });
    expect(
      await run(probe(body, { network: [origin] }), { url: `${origin}/away` }, { allowed: true })
    ).toMatchObject({
      error: { message: expect.stringContaining('没有声明要访问 https://example.com') }
    });
    expect(seen).toEqual(['GET /away']);
    expect(await run(probe(body, { network: [origin] }), { url }, { allowed: true })).toMatchObject(
      {
        output: { value: 'true' },
        http: [{ method: 'GET', url, status: 200 }]
      }
    );
  });

  it('lets only an operation that declares it change something outside', async () => {
    const body =
      "await fetch(input.url!, { method: 'POST', body: 'x' });\nreturn { value: 'sent' };";
    const url = `${origin}/send`;
    seen.length = 0;
    expect(await run(probe(body, { network: [origin] }), { url }, { allowed: true })).toMatchObject(
      {
        error: { message: expect.stringContaining('声明为只读') }
      }
    );
    expect(seen).toEqual([]);
    expect(
      await run(
        probe(body, { network: [origin], effect: 'external-unknown' }),
        { url },
        { allowed: true }
      )
    ).toMatchObject({ output: { value: 'sent' } });
    expect(seen).toEqual(['POST /send']);
  });

  it('keeps a run as a case that repeats without the network', async () => {
    const source = probe(
      'return { value: String((await (await fetch(input.url!)).json()).rain) };',
      { network: [origin] }
    );
    const url = `${origin}/weather`;
    const first = await run(source, { url }, { allowed: true });
    const saved = caseFromRun(source, first, '北京有雨');
    const withCase = [...source, ...saved];
    const { project, problems } = compileProject(withCase);
    expect(problems).toEqual([]);
    seen.length = 0;
    expect(await runCases(project!, project!.cases, { files: withCase })).toMatchObject([
      { name: '北京有雨', ok: true }
    ]);
    expect(seen).toEqual([]);
    const [entry] = project!.cases;
    expect(
      await runCase(project!, { ...entry!, expect: { value: 'false' } }, { files: withCase })
    ).toMatchObject({ ok: false, reason: 'value：期望 "false"，实际是 "true"' });
    expect(await runCase(project!, { ...entry!, http: [] }, { files: withCase })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('没有录制')
    });
    const second = caseFromRun(withCase, first, '再来一次').at(-1)!;
    expect(new TextDecoder().decode(second.content).match(/^- name:/gm)).toHaveLength(2);
  });

  it('carries the npm packages the project installed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-project-'));
    try {
      await writeProjectFiles(directory, [
        ...probe('return { value: shout(input.text!) };', {
          before: "import { shout } from 'shout';"
        }),
        ...files({
          'package.json': JSON.stringify({
            name: 'probe',
            type: 'module',
            main: 'index.js',
            dependencies: { shout: '^1.0.0' }
          }),
          'node_modules/shout/package.json': JSON.stringify({
            name: 'shout',
            version: '1.0.0',
            type: 'module',
            main: 'main.js',
            dependencies: { mark: '^2.0.0' }
          }),
          'node_modules/shout/main.js':
            "import mark from 'mark';\nexport const shout = (text) => text.toUpperCase() + mark;",
          'node_modules/mark/package.json': JSON.stringify({ name: 'mark', version: '2.0.0' }),
          'node_modules/mark/index.js': "module.exports = '!';"
        })
      ]);
      await writeFile(join(directory, '.env'), 'SECRET=1');
      await symlink('/etc/hosts', join(directory, 'hosts'));
      const { project, problems, files: read } = await loadProject(directory);
      expect(problems).toEqual([]);
      expect(read.map(({ path }) => path)).toEqual(['index.ts', 'keeco.yaml', 'package.json']);
      expect(
        await runOperation(
          project!,
          'probe.run',
          { text: 'hi' },
          { files: read, allowed: () => false }
        )
      ).toMatchObject({ output: { value: 'HI!' } });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it('refuses linked dependencies and refuses writes through a linked tests directory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-project-links-'));
  const outside = await mkdtemp(join(tmpdir(), 'keeco-project-outside-'));
  try {
    await writeProjectFiles(
      directory,
      files({
        'package.json': JSON.stringify({ name: 'sample', dependencies: { outside: '1.0.0' } })
      })
    );
    await writeFile(
      join(outside, 'package.json'),
      JSON.stringify({ name: 'outside', version: '1.0.0' })
    );
    await symlink(outside, join(directory, 'node_modules'), 'dir');
    await symlink(outside, join(directory, 'tests'), 'dir');
    await expect(
      writeProjectFiles(directory, files({ 'tests/run.yml': '- name: example' }))
    ).rejects.toThrow();
    await expect(
      writeProjectFiles(directory, files({ '../run.yml': '- name: example' }))
    ).rejects.toThrow();
    await writeProjectFiles(
      outside,
      files({ 'outside/package.json': JSON.stringify({ name: 'outside', version: '1.0.0' }) })
    );
    expect((await loadProject(directory)).problems[0]?.code).toBe('project_unreadable');
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
