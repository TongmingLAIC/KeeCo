import { pluginTool } from '../lib/plugin-tools.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  PDFDocument,
  PDFName,
  PDFDict,
  PDFString,
  PDFHexString,
  PDFArray,
  PDFRawStream
} from 'pdf-lib';
import { unzipSync, strFromU8 } from 'fflate';
import type { APIRequestContext } from 'playwright';
import type { LocalRunLedger } from '@keeco/plugin-platform';

export async function officeTaskPdf() {
  const pdf = await PDFDocument.create();
  pdf.addPage([500, 700]).drawText('Original PDF - isolated document authorization');
  return Buffer.from(await pdf.save());
}

export function officeTaskPrompt(attachmentId: string) {
  return `本次要完成七份隔离验收文档，不读取项目文件，不写入文件系统，使用 Office 文档所有者的工具。
分别创建 report.docx、budget.xlsx、review.pptx、notes.md(format=markdown)、notes.txt(format=text)、result.ts(format=code)，每种只创建一份；通过 office.open 打开附件 ${attachmentId} 为第七份 PDF，不要尝试新建 PDF。
先创建 Word，成功后调用 session.question 问正文用中文还是英文，等我回答后继续同一任务和同一文档。随后创建其余五份并导入 PDF。
所有后续修改至少分两轮：第一轮给每份写入初步内容，第二轮再逐个返回修改这些原文档，不能重新创建，也不要把多份文档合成一份。
Word、PPT、Markdown、纯文本和代码均需保留三个可核对标记 phase-one、phase-two、phase-three。每份创建后的写入至少两次实际成功的 compose 或 transact；使用最新回执中的版本、摘要和真实文档 ID。
Word 用段落追加；PPT 最终只有一张简短汇报页，可以 compose/transact，不必逐页生成；Markdown 和纯文本使用 patchSourceRange 或 replaceSourceText；result.ts 写一个返回 75 的函数，三个标记可放在注释。
Excel 表格 A1=phase-one,B1=120,A2=phase-two,B2=45,A3=phase-three,B3公式=B1-B2,B4公式=B3*0.9。先保存前两行，之后返回添加第三行和两个公式；结果应为75和67.5，不能以常量替代公式。
PDF 只添加/修改原生文字批注：先添加 phase-one，之后回到同一批注修改为 phase-three，保留原始正文和页数。不要修改 PDF 正文。
PDF 批注修改后，再用同一 attachmentId 调用一次 office.open，确认返回原 documentId 和修改后的批注，不能重复导入新文档。最后逐份 inspect 核对实际保存内容，然后 export 七份下载文件。先读取需要的正式命令结构，不猜测命令名。遇到工具错误按真实错误纠正，绝不编造成功。`;
}

const object = (input: unknown): Record<string, unknown> => {
  if (typeof input === 'string') {
    try {
      return object(JSON.parse(input));
    } catch {
      return {};
    }
  }
  return input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
};
const resultOf = (value: unknown) => {
  const outer = object(value);
  return object(outer.value ?? outer);
};

export async function verifyOfficeTaskWorkflow(input: {
  calls: Awaited<ReturnType<LocalRunLedger['loadCorrelations']>>;
  request: APIRequestContext;
  origin: string;
  evidence: string;
  approvals: { tool: string; callId: string }[];
}) {
  const { calls, request, origin, evidence, approvals } = input;
  const operation = (call: (typeof calls)[number]) =>
    call.providerOrTool?.startsWith('office.')
      ? call.providerOrTool.slice(7)
      : String(call.intent?.arguments.operation ?? '');
  const successes = calls.filter(
    (call) => call.kind === 'tool' && call.receipt?.outcome === 'succeeded'
  );
  const entries = successes.filter((call) => ['create', 'open'].includes(operation(call)));
  const created = entries.filter(
    (call, index) =>
      entries.findIndex(
        (entry) =>
          resultOf(entry.receipt?.result).documentId === resultOf(call.receipt?.result).documentId
      ) === index
  );
  assert.equal(entries.filter((call) => operation(call) === 'create').length, 6);
  assert(
    entries.filter((call) => operation(call) === 'open').length >= 2,
    'Reopen the same PDF through its owner'
  );
  const expected = ['docx', 'xlsx', 'pptx', 'markdown', 'text', 'code', 'pdf'];
  assert.equal(created.length, expected.length, 'Exactly one created/imported document per format');
  assert.equal(
    approvals.length,
    expected.length,
    'Exactly one authorization per document, no per-write prompts'
  );
  const results = [];
  for (const format of expected) {
    const entries = created.filter((call) => resultOf(call.receipt?.result).format === format);
    assert.equal(entries.length, 1, format);
    const entry = entries[0]!;
    const documentId = resultOf(entry.receipt?.result).documentId;
    assert.equal(typeof documentId, 'string');
    const documentCalls = successes.filter(
      (call) => resultOf(call.receipt?.result).documentId === documentId
    );
    const writes = documentCalls.filter((call) =>
      ['compose', 'transact'].includes(operation(call))
    );
    assert(writes.length >= 2, `${format}: two real writes required`);
    assert(
      documentCalls.some((call) => operation(call) === 'inspect'),
      `${format}: saved inspection required`
    );
    const exported = documentCalls.filter((call) => operation(call) === 'export').at(-1);
    assert(exported, `${format}: export required`);
    const attachmentIds = new Set<string>();
    const visit = (value: unknown): void => {
      if (typeof value === 'string') {
        try {
          visit(JSON.parse(value));
        } catch {
          /* Text. */
        }
      } else if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object')
        for (const [key, child] of Object.entries(value)) {
          if (key === 'attachmentId' && typeof child === 'string') attachmentIds.add(child);
          else visit(child);
        }
    };
    visit(exported.receipt?.result);
    assert.equal(attachmentIds.size, 1);
    const attachmentId = [...attachmentIds][0]!;
    const url =
      origin +
      '/api/self/v1/agent-attachments/download?attachmentId=' +
      encodeURIComponent(attachmentId);
    const download = await request.get(url);
    assert.equal(download.status(), 200);
    assert.equal((await fetch(url)).status, 401);
    const bytes = await download.body();
    let text = '';
    if (['docx', 'xlsx', 'pptx'].includes(format)) {
      const zip = unzipSync(bytes);
      text = Object.entries(zip)
        .filter(([name]) => name.endsWith('.xml'))
        .map(([, data]) => strFromU8(data))
        .join('\n');
      if (format === 'xlsx') {
        assert.match(text, /<f[^>]*>[^<]*B1\s*-\s*B2[^<]*<\/f>/);
        assert.match(text, /<f[^>]*>[^<]*B3\s*\*\s*0\.9[^<]*<\/f>/);
        const { XlsxFormatEngine } = await pluginTool<{
          XlsxFormatEngine: new () => {
            inspect(bytes: Uint8Array): { metadata: Record<string, unknown> };
          };
        }>('office.spreadsheet');
        const metadata = new XlsxFormatEngine().inspect(bytes).metadata;
        const sheet = object((metadata.sheets as unknown[])[0]);
        const cells = (sheet.cells as unknown[]).map(object);
        for (const [cell, value] of [
          ['B3', 75],
          ['B4', 67.5]
        ] as const) {
          const saved = cells.find((entry) => entry.cell === cell);
          assert(saved, `Excel ${cell}`);
          assert.equal(saved.calculation, 'calculated');
          assert.equal(Number(saved.value), value);
        }
      }
      if (format === 'pptx')
        assert.equal(
          Object.keys(zip).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name)).length,
          1
        );
    } else if (format === 'pdf') {
      const pdf = await PDFDocument.load(bytes);
      assert.equal(pdf.getPageCount(), 1);
      const source = await PDFDocument.load(await readFile(join(evidence, 'source.pdf')));
      const contentStreams = (document: PDFDocument) => {
        const contents = document.getPage(0).node.lookup(PDFName.of('Contents'));
        const streams = contents instanceof PDFArray ? contents.asArray() : [contents];
        return streams.map((ref) => {
          const stream = document.context.lookup(ref);
          assert(stream instanceof PDFRawStream, 'PDF page content stream required');
          return Buffer.from(stream.contents).toString('base64');
        });
      };
      assert.deepEqual(
        contentStreams(pdf),
        contentStreams(source),
        'PDF original body is unchanged'
      );
      for (const ref of pdf.getPage(0).node.Annots()?.asArray() ?? []) {
        const note = pdf.context.lookup(ref, PDFDict);
        const contents = note.lookup(PDFName.of('Contents'));
        if (contents instanceof PDFString || contents instanceof PDFHexString)
          text += contents.decodeText();
      }
    } else text = bytes.toString('utf8');
    for (const marker of format === 'pdf'
      ? ['phase-three']
      : ['phase-one', 'phase-two', 'phase-three'])
      assert(text.includes(marker), `${format}: ${marker}`);
    const extension =
      format === 'markdown' ? 'md' : format === 'text' ? 'txt' : format === 'code' ? 'ts' : format;
    await writeFile(join(evidence, `result.${extension}`), bytes);
    results.push({ format, documentId, writes: writes.length, attachmentId, bytes: bytes.length });
  }
  // Returning to the first document after creating the others proves grants coexist.
  const firstId = resultOf(created[0]!.receipt?.result).documentId;
  const lastEntryIndex = calls.indexOf(created.at(-1)!);
  assert(
    calls
      .slice(lastEntryIndex + 1)
      .some(
        (call) =>
          resultOf(call.receipt?.result).documentId === firstId &&
          ['compose', 'transact'].includes(operation(call)) &&
          call.receipt?.outcome === 'succeeded'
      )
  );
  return results;
}
