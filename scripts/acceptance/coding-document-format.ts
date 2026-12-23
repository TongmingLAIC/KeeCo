import type { CallCorrelationRecord } from '@keeco/harness';
import type { createLocalCodeSandbox } from '@keeco/execution-plane';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';

const shared = 'src/client/shared/domain/documentFormat.ts';
const card = 'packages/plugins/src/modules/sessions/client/attachmentPresentation.ts';
const types = 'src/client/shared/api/types/office.ts';
const regression = 'test/regression.test.mjs';
const imports = `import assert from 'node:assert/strict';
import { documentFormatOf, resolveOfficeDocumentFormat } from './load.ts';`;

export const documentFormatScenario = {
  name: 'KeeCo 附件与办公预览格式识别',
  mutablePaths: [shared, card, regression],
  regression,
  allowNodeVersion: true,
  testCommand: ['node', '--test'],
  objective:
    '修复 KeeCo 聊天附件和办公预览对同一文档识别不一致的问题。比如无后缀的 PDF 带参数时无法预览。请阅读仓库说明，自行定位原因，检查现有测试还漏了什么并补回归用例。先复现，再修复，复测并查看最终 Git 差异。只改必要的实现和回归用例，不提交。说明补测的行为、实际结果和仍未验证的部分。',
  get files(): Record<string, string> {
    const source = (path: string) =>
      readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
    return {
      [shared]: source(shared),
      [card]: source(card),
      [types]: source(types),
      'AGENTS.md': `这是 KeeCo 当前客户端相关源码的摘取。用 Node 24，测试前后均在根目录执行 node --test。可在 test/regression.test.mjs 中增加断言，测试加载器已处理项目别名。只改必要的实现与该回归文件，保留现有用例。不要安装依赖、改说明或提交。\n`,
      'README.md': `聊天附件卡片和办公预览的格式识别应保持一致。已知文件名后缀优先。引擎格式提示和媒体类型不受大小写、首尾空白和媒体类型参数影响。支持现有 Office 媒体类型以及 PDF、Markdown 和纯文本。保留原有别名、路径名和代码文件的识别。未知提示必须跳过，不可把未知媒体类型猜成已知格式，也不能阻断后续有效提示。保持两个公开入口的返回约定。\n`,
      'test/load.ts': `import { registerHooks } from 'node:module';
registerHooks({resolve(id, context, next) {
  if (!id.startsWith('@keeco/shared/')) return next(id,context);
  return next(new URL('../src/client/shared/' + id.slice('@keeco/shared/'.length) + '.ts',import.meta.url).href,context);
}});
export const {resolveOfficeDocumentFormat} = await import('../${shared}');
export const {documentFormatOf} = await import('../${card}');
`,
      'test/document.test.mjs': `import test from 'node:test';
${imports}
test('PDF without extension', () => {
  assert.equal(documentFormatOf('报告','application/pdf; charset=utf-8'), 'pdf');
  assert.equal(resolveOfficeDocumentFormat('application/pdf; charset=utf-8'), 'pdf');
});
`,
      [regression]: `import test from 'node:test';
${imports}
test('legacy Office documents', () => {
  assert.equal(documentFormatOf('论文.doc', 'application/msword'), 'docx');
  assert.equal(documentFormatOf('台账.xls', 'application/vnd.ms-excel'), 'xlsx');
  assert.equal(documentFormatOf('deck.ppt'), 'pptx');
  assert.equal(documentFormatOf('notes.docm'), 'docx');
  assert.equal(documentFormatOf('archive.zip'), 'other');
});
`
    };
  },
  independentSuccess: 'document format checks passed',
  independentCheck: `
import assert from 'node:assert/strict';
import { documentFormatOf, resolveOfficeDocumentFormat } from './test/load.ts';

for (const [mime, format] of [
  ['  Application/PDF ; name="file.docx" ', 'pdf'],
  ['TEXT/PLAIN; charset=UTF-8', 'text'],
  ['Text/MarkDown; charset=utf-8', 'markdown'],
  ['APPLICATION/MSWORD; version=1', 'docx'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document; charset=utf-8', 'docx'],
  ['application/vnd.ms-excel; charset=UTF-8', 'xlsx'],
  ['application/vnd.ms-powerpoint; name=deck.ppt', 'pptx']
]) {
  assert.equal(resolveOfficeDocumentFormat(mime), format, mime);
  assert.equal(documentFormatOf('附件', mime), format, mime);
}

for (const [name, format] of [
  ['文稿.DoC', 'docx'], ['台账.xls', 'xlsx'], ['放映.PPsX', 'pptx'],
  ['notes.MD', 'markdown'], ['main.TSX', 'code'], ['sample.py', 'code'],
  ['reports/文稿.DoC', 'docx'], ['src/index.TSX', 'code']
]) {
  assert.equal(resolveOfficeDocumentFormat(name, 'application/pdf'), format, name);
  assert.equal(documentFormatOf(name, 'application/pdf'), format, name);
}

for (const hint of [
  'constructor', '__proto__', 'archive.zip', 'application/x-unknown; name=report.pdf',
  'application/x-keeco.docx', 'application/not-a-type+pdf'
]) {
  assert.equal(resolveOfficeDocumentFormat(hint), undefined, hint);
  assert.equal(documentFormatOf('附件', hint), 'other', hint);
  assert.equal(resolveOfficeDocumentFormat(undefined, hint, 'deck.ppt'), 'pptx', hint);
}

assert.equal(documentFormatOf('constructor', 'text/plain'), 'text');
assert.equal(documentFormatOf('__proto__', 'application/pdf'), 'pdf');
assert.equal(resolveOfficeDocumentFormat('  DOCX  '), 'docx');
console.log('document format checks passed');
`
};

// Run only the new regression file against the original modules. The public PDF
// case already fails on the baseline and would mask an ineffective new test.
export async function regressionExposesFailure(
  sandbox: Pick<ReturnType<typeof createLocalCodeSandbox>, 'run'>,
  directory: string,
  files: Record<string, string>,
  updated: string,
  signal: AbortSignal
) {
  for (const [path, source] of Object.entries(files)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), path === regression ? updated : source);
  }
  const result = await sandbox.run({
    directory,
    command: ['node', '--test', regression],
    cwd: '',
    timeoutMs: 15000,
    signal
  });
  return (
    result.exitCode === 1 && (result.stdout.text + result.stderr.text).includes('ERR_ASSERTION')
  );
}

export async function writeDocumentFormatEvidence(
  evidence: string,
  correlations: readonly CallCorrelationRecord[]
) {
  const steps = correlations
    .filter((row) => row.kind === 'tool')
    .map((row) => {
      const args = row.intent?.arguments;
      const value = (
        row.receipt?.result as
          | {
              value?: {
                id?: string;
                file?: { version: number };
                result?: { exitCode: number };
                status?: string;
                retry?: unknown;
              };
            }
          | undefined
      )?.value;
      return {
        tool: row.providerOrTool,
        outcome: row.receipt?.outcome,
        at: row.receiptRecordedAt,
        ...(row.providerOrTool.startsWith('workspace.files.')
          ? { path: args?.path, version: value?.file?.version }
          : {}),
        ...(row.providerOrTool === 'agent.plan'
          ? { steps: args?.steps, changeReason: args?.changeReason }
          : {}),
        ...(row.providerOrTool === 'project.process.run'
          ? {
              id: value?.id,
              exitCode: value?.result?.exitCode,
              retry: value?.retry,
              verifyBehavior: args?.verifyBehavior
            }
          : {}),
        ...(row.providerOrTool === 'agent.finish'
          ? { status: value?.status, summary: args?.summary }
          : {})
      };
    });
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(evidence, 'steps.json'), JSON.stringify(steps, null, 2) + '\n', {
    mode: 0o600
  });

  const usage = correlations
    .filter((row) => row.kind === 'model')
    .map((row) => ({
      started: row.intentRecordedAt,
      finished: row.receiptRecordedAt,
      outcome: row.receipt?.outcome,
      prompt: row.receipt?.usage?.promptTokens,
      completion: row.receipt?.usage?.completionTokens,
      total: row.receipt?.usage?.totalTokens,
      cacheRead: row.receipt?.usage?.cacheReadTokens
    }));
  await writeFile(join(evidence, 'ledger-usage.json'), JSON.stringify(usage, null, 2) + '\n', {
    mode: 0o600
  });
}
