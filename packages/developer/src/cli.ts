import { watch } from 'node:fs';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadProject, writeProjectFiles, type LoadedProject } from './load.js';
import type { ProjectProblem } from './problems.js';
import { runCases, runOperation, type CaseResult, type OperationRun } from './run.js';
import { caseFromRun } from './save-case.js';
import { projectTemplate } from './template.js';

const usage = `用法：
  keeco new <目录>                          新建能力项目
  keeco check [目录]                        检查，不运行代码
  keeco run <操作> [--input '{…}'] [目录]   运行一次
  keeco test [目录] [--case <名称>]         运行用例，不访问外网
  keeco dev [目录]                          保存后自动检查并运行用例

选项：
  --json            输出 JSON
  --input <JSON>    操作的输入，@文件 表示从文件读取
  --save <名称>     把这次运行存为用例
  --allow-network   允许访问 keeco.yaml 声明的网站
  --no-sandbox      同意在没有系统隔离的情况下运行
  --timeout <秒>    单次运行的时限，默认 30`;

class UsageError extends Error {}
const print = (text: string) => process.stdout.write(`${text}\n`);

const place = (at: { path?: string; line?: number; column?: number }) =>
  at.path ? `${at.path}${at.line ? `:${at.line}${at.column ? `:${at.column}` : ''}` : ''}` : '';
const showProblems = (problems: readonly ProjectProblem[]) => {
  for (const problem of problems)
    print(
      `${problem.severity === 'error' ? '错误' : '提醒'}  ${problem.message}${problem.path ? `  (${place(problem)})` : ''}`
    );
};
const shownExchanges = (run: OperationRun) => ({
  ...run,
  http: run.http.map(({ body, ...exchange }) => ({
    ...exchange,
    bytes: body.byteLength,
    ...(/json|^text\//.test(exchange.type) ? { body: new TextDecoder().decode(body) } : {})
  }))
});
function showRun(run: OperationRun) {
  for (const { level, text } of run.logs)
    print(`${level === 'info' ? '日志' : level}  ${text.trimEnd()}`);
  for (const { method, url, status, durationMs } of run.http)
    print(`网络  ${method} ${url} → ${status}，${durationMs} 毫秒`);
  if (run.error) {
    print(`失败  ${run.error.message}${run.error.path ? `  (${place(run.error)})` : ''}`);
    if (run.error.excerpt) print(`      ${run.error.excerpt}`);
  } else print(JSON.stringify(run.output, null, 2));
  print(`${run.ok ? '成功' : '未成功'}，用时 ${run.durationMs} 毫秒`);
}
function showCases(results: readonly CaseResult[]) {
  for (const { ok, name, reason, run, path, line } of results) {
    print(`${ok ? '通过' : '失败'}  ${name}${ok ? '' : `  (${path}:${line})`}`);
    if (ok) continue;
    print(`      ${reason}`);
    if (run.error?.path) print(`      ${place(run.error)}  ${run.error.excerpt ?? ''}`);
    for (const { text } of run.logs) print(`      日志 ${text.trimEnd()}`);
  }
  const passed = results.filter(({ ok }) => ok).length;
  print(results.length ? `用例 ${passed}/${results.length} 通过` : '还没有用例');
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      allowNegative: true,
      options: {
        json: { type: 'boolean' },
        input: { type: 'string' },
        save: { type: 'string' },
        case: { type: 'string' },
        timeout: { type: 'string' },
        sandbox: { type: 'boolean', default: true },
        'allow-network': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' }
      }
    });
  } catch (cause) {
    throw new UsageError((cause as Error).message);
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    print(usage);
    return command || values.help ? 0 : 2;
  }
  const timeoutMs = values.timeout ? Number(values.timeout) * 1000 : undefined;
  if (timeoutMs !== undefined && !(timeoutMs > 0 && timeoutMs <= 2_147_483_647))
    throw new UsageError('--timeout 需要是正数。');
  const optionsFor = (loaded: LoadedProject) => ({
    files: loaded.files,
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(values.sandbox ? {} : { unconfined: true })
  });
  const answer = (value: unknown, show: () => void) =>
    values.json ? print(JSON.stringify(value, null, 2)) : show();

  if (command === 'new') {
    const target = rest[0];
    if (!target) throw new UsageError('请写明新项目的目录。');
    const directory = resolve(target);
    const files = projectTemplate({ name: basename(directory) });
    await mkdir(directory, { recursive: true });
    if ((await readdir(directory)).some((name) => !name.startsWith('.')))
      throw new UsageError(`${directory} 不是空文件夹。`);
    await writeProjectFiles(directory, files);
    answer({ directory, files: files.map(({ path }) => path) }, () =>
      print(
        `已创建 ${directory}\n接下来：编辑 keeco.yaml 和 index.ts，然后运行 keeco test ${target}`
      )
    );
    return 0;
  }
  if (command === 'check') {
    const { project, problems } = await loadProject(resolve(rest[0] ?? '.'));
    const ok = !problems.some(({ severity }) => severity === 'error');
    answer(
      {
        ok,
        problems,
        operations: project?.operations ?? [],
        skills: project?.skills ?? [],
        network: project?.network ?? [],
        cases:
          project?.cases.map(({ name, operation, path, line }) => ({
            name,
            operation,
            path,
            line
          })) ?? []
      },
      () => {
        showProblems(problems);
        if (project)
          print(
            `${ok ? '检查通过' : '检查未通过'}：${project.operations.length} 个操作，${project.skills.length} 个技能，${project.cases.length} 个用例`
          );
      }
    );
    return ok ? 0 : 1;
  }
  if (command === 'run') {
    const [operation, target] = rest;
    if (!operation) throw new UsageError('请写明要运行的操作。');
    const directory = resolve(target ?? '.');
    const text = values.input?.startsWith('@')
      ? await readFile(values.input.slice(1), 'utf8')
      : (values.input ?? '{}');
    let input: unknown;
    try {
      input = JSON.parse(text);
    } catch {
      throw new UsageError('--input 不是合法的 JSON。');
    }
    const loaded = await loadProject(directory);
    if (!loaded.project || loaded.problems.some(({ severity }) => severity === 'error')) {
      answer({ ok: false, problems: loaded.problems }, () => showProblems(loaded.problems));
      return 1;
    }
    if (values.save && loaded.project.cases.some((entry) => entry.name === values.save))
      throw new UsageError('已有同名用例。');
    if (!loaded.project.operations.some(({ id }) => id === operation))
      throw new UsageError(`没有名为 ${operation} 的操作。`);
    const run = await runOperation(loaded.project, operation, input, {
      ...optionsFor(loaded),
      allowed: () => values['allow-network'] === true
    });
    const saved = values.save ? caseFromRun(loaded.files, run, values.save) : [];
    await writeProjectFiles(directory, saved, { previous: loaded.files });
    answer(
      { ...shownExchanges(run), ...(saved.length ? { saved: saved.map(({ path }) => path) } : {}) },
      () => {
        showRun(run);
        if (run.error?.origin) print('加上 --allow-network 表示允许访问声明过的网站。');
        if (run.error?.stage === 'isolation') print('加上 --no-sandbox 表示同意不隔离运行。');
        if (saved.length) print(`已存为用例：${saved.at(-1)!.path}`);
      }
    );
    return run.ok ? 0 : 1;
  }
  if (command === 'test' || command === 'dev') {
    const directory = resolve(rest[0] ?? '.');
    const round = async (signal?: AbortSignal) => {
      const loaded = await loadProject(directory);
      const ok = !loaded.problems.some(({ severity }) => severity === 'error');
      const cases = loaded.project?.cases.filter(
        ({ name }) => values.case === undefined || name === values.case
      );
      if (ok && values.case && !cases?.length)
        throw new UsageError(`没有名为 ${values.case} 的用例。`);
      const results =
        ok && loaded.project
          ? await runCases(loaded.project, cases!, {
              ...optionsFor(loaded),
              ...(signal ? { signal } : {})
            })
          : [];
      signal?.throwIfAborted();
      answer(
        {
          ok: ok && results.every((result) => result.ok),
          problems: loaded.problems,
          cases: results.map((result) => ({ ...result, run: shownExchanges(result.run) }))
        },
        () => {
          showProblems(loaded.problems);
          if (ok) showCases(results);
        }
      );
      return ok && results.every((result) => result.ok) ? 0 : 1;
    };
    if (command === 'test') return round();
    let current = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const next = () => {
      current.abort();
      current = new AbortController();
      const { signal } = current;
      if (!values.json) print(`\n${new Date().toLocaleTimeString()}`);
      round(signal).catch((cause: unknown) => {
        if (!signal.aborted) print(`错误  ${(cause as Error).message}`);
      });
    };
    watch(directory, { recursive: true }, (_event, name) => {
      if (name && /(?:^|[\\/])(?:\.[^\\/]*|node_modules)(?:[\\/]|$)/.test(name)) return;
      clearTimeout(timer);
      timer = setTimeout(next, 150);
    });
    next();
    return new Promise<number>(() => {});
  }
  throw new UsageError(`没有 ${command} 这个命令。`);
}

main().then(
  (code) => (process.exitCode = code),
  (cause: unknown) => {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (process.argv.includes('--json')) {
      print(JSON.stringify({ ok: false, error: { message } }));
      process.exitCode = cause instanceof UsageError ? 2 : 1;
      return;
    }
    process.stderr.write(`${message}\n`);
    if (cause instanceof UsageError) process.stderr.write(`\n${usage}\n`);
    process.exitCode = cause instanceof UsageError ? 2 : 1;
  }
);
