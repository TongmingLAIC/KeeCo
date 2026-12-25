import { LineCounter, isNode, isSeq, parseDocument } from 'yaml';
import { z } from 'zod';
import { textOf, type ProjectFile, type ProjectProblem } from './problems.js';

const exchangeSchema = z
  .strictObject({
    method: z.string().default('GET'),
    url: z.url(),
    status: z.int().min(200).max(599).default(200),
    type: z.string().optional(),
    /** One of the three carries the body. */
    json: z.unknown().optional(),
    text: z.string().optional(),
    file: z.string().optional()
  })
  .refine(
    ({ file, json, text }) => [file, json, text].filter((value) => value !== undefined).length <= 1,
    {
      message: '响应内容只能选择 file、json 或 text 中的一种。'
    }
  );
const caseSchema = z.strictObject({
  name: z.string().min(1),
  operation: z.string().min(1),
  input: z.record(z.string(), z.unknown()).default({}),
  http: z.array(exchangeSchema).default([]),
  expect: z.unknown().optional(),
  /** Part of the message the operation is meant to fail with. */
  error: z.string().min(1).optional()
});
export type RecordedExchange = z.infer<typeof exchangeSchema>;
export type OperationCase = z.infer<typeof caseSchema> & { path: string; line: number };

export function readCases(files: readonly ProjectFile[], operations: ReadonlySet<string>) {
  const cases: OperationCase[] = [];
  const problems: ProjectProblem[] = [];
  const names = new Set<string>();
  const paths = new Set(files.map((file) => file.path));
  for (const file of files) {
    if (!/^tests\/(?!fixtures\/).*\.ya?ml$/.test(file.path)) continue;
    const lines = new LineCounter();
    const document = parseDocument(textOf(file), { lineCounter: lines });
    const report = (line: number, subject: string, message: string) =>
      problems.push({
        severity: 'error',
        code: 'case_invalid',
        subject,
        message,
        path: file.path,
        line
      });
    const broken = document.errors[0];
    if (broken) {
      report(broken.linePos?.[0].line ?? 1, file.path, broken.message.split('\n')[0]!);
      continue;
    }
    if (document.contents === null) continue;
    if (!isSeq(document.contents)) {
      report(1, file.path, '用例文件是一个列表，每一项以 - name: 开头。');
      continue;
    }
    for (const [index, item] of document.contents.items.entries()) {
      const line = isNode(item) && item.range ? lines.linePos(item.range[0]).line : 1;
      const parsed = caseSchema.safeParse(isNode(item) ? item.toJS(document) : item, {
        error: z.locales.zhCN().localeError
      });
      const subject = parsed.success ? parsed.data.name : `第 ${index + 1} 个用例`;
      if (!parsed.success) {
        const [issue] = parsed.error.issues;
        report(line, subject, `${issue!.path.join('.') || subject}：${issue!.message}`);
        continue;
      }
      const entry = parsed.data;
      if (names.has(entry.name)) {
        report(line, subject, '用例名称重复，请为每个用例指定不同的名称。');
        continue;
      }
      names.add(entry.name);
      if (!operations.has(entry.operation)) {
        report(line, subject, `没有名为 ${entry.operation} 的操作。`);
        continue;
      }
      if ((entry.expect === undefined) === (entry.error === undefined)) {
        report(line, subject, '写明 expect（期望结果）或 error（期望的报错），二选一。');
        continue;
      }
      const missing = entry.http.find(
        ({ file: fixture }) => fixture && !paths.has(`tests/${fixture}`)
      );
      if (missing) {
        report(line, subject, `找不到录制的响应 tests/${missing.file}。`);
        continue;
      }
      cases.push({ ...entry, path: file.path, line });
    }
  }
  return { cases, problems };
}

/** Compares only what the author wrote. Lists have to match in length. */
export function mismatchOf(expected: unknown, actual: unknown, at = ''): string | null {
  const place = at || '结果';
  const shown = (value: unknown) => {
    const text = JSON.stringify(value) ?? '无';
    return text.length > 120 ? `${text.slice(0, 120)}…` : text;
  };
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return `${place}：期望列表，实际是 ${shown(actual)}`;
    if (actual.length !== expected.length)
      return `${place}：期望 ${expected.length} 项，实际 ${actual.length} 项`;
    for (const [index, value] of expected.entries()) {
      const found = mismatchOf(value, actual[index], `${at}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (typeof expected === 'object' && expected !== null) {
    if (typeof actual !== 'object' || actual === null || Array.isArray(actual))
      return `${place}：期望对象，实际是 ${shown(actual)}`;
    for (const [key, value] of Object.entries(expected)) {
      const found = mismatchOf(
        value,
        (actual as Record<string, unknown>)[key],
        at ? `${at}.${key}` : key
      );
      if (found) return found;
    }
    return null;
  }
  return Object.is(expected, actual)
    ? null
    : `${place}：期望 ${shown(expected)}，实际是 ${shown(actual)}`;
}
