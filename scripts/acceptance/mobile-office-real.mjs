import assert from 'node:assert/strict';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  renameSync,
  rmSync,
  readdirSync,
  statSync
} from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { acceptMobileOfficeReader } from './mobile-office-reader-real.mjs';

/** Actual isolated disk I/O for the native file facility in the bare-VM acceptance host. */
export function officeAcceptanceFiles(root) {
  const staging = join(root, 'staging'),
    blobs = join(root, 'blobs');
  mkdirSync(staging, { recursive: true });
  mkdirSync(blobs, { recursive: true });
  const reads = new Map();
  let handle = 0;
  const path = (directory, key) => {
    assert.match(key, /^[a-zA-Z0-9._/-]+$/);
    assert.ok(!key.split('/').some((part) => !part || part === '.' || part === '..'));
    return join(directory, key);
  };
  return {
    call(operation, raw) {
      const input = JSON.parse(raw);
      let value = null;
      switch (operation) {
        case 'begin':
          writeFileSync(path(staging, input.stagingId), new Uint8Array(), { flag: 'wx' });
          break;
        case 'append': {
          const bytes = Buffer.from(input.data, 'base64');
          assert.ok(bytes.length <= 65536);
          appendFileSync(path(staging, input.stagingId), bytes);
          break;
        }
        case 'inspect': {
          const bytes = readFileSync(path(staging, input.stagingId));
          value = {
            sizeBytes: bytes.length,
            digestHex: createHash('sha256').update(bytes).digest('hex')
          };
          break;
        }
        case 'commit': {
          const bytes = readFileSync(path(staging, input.stagingId));
          assert.equal(createHash('sha256').update(bytes).digest('hex'), input.digestHex);
          value = `objects/${input.digestHex.slice(0, 2)}/${input.digestHex.slice(2, 4)}/${input.digestHex}.${input.stagingId}`;
          mkdirSync(dirname(path(blobs, value)), { recursive: true });
          renameSync(path(staging, input.stagingId), path(blobs, value));
          break;
        }
        case 'read-open': {
          const bytes = readFileSync(path(blobs, input.blobKey));
          reads.set(++handle, { bytes, offset: 0 });
          value = { handle, sizeBytes: bytes.length };
          break;
        }
        case 'read': {
          const reader = reads.get(input.handle);
          assert.ok(reader);
          const chunk = reader.bytes.subarray(reader.offset, reader.offset + 65536);
          reader.offset += chunk.length;
          value = { data: chunk.toString('base64'), done: chunk.length === 0 };
          break;
        }
        case 'read-close':
          reads.delete(input.handle);
          break;
        case 'info':
          try {
            value = { sizeBytes: statSync(path(blobs, input.blobKey)).size };
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
          break;
        case 'delete':
          rmSync(path(blobs, input.blobKey), { force: true });
          break;
        case 'discard':
          rmSync(path(staging, input.stagingId), { force: true });
          break;
        case 'list': {
          const keys = readdirSync(input.kind === 'staging' ? staging : blobs, { recursive: true })
            .filter((key) =>
              statSync(path(input.kind === 'staging' ? staging : blobs, key)).isFile()
            )
            .sort()
            .filter((key) => key > (input.after ?? ''));
          const page = keys.slice(0, 100);
          value = { keys: page, nextCursor: keys.length > 100 ? page.at(-1) : null };
          break;
        }
        case 'dispose':
          reads.clear();
          break;
        default:
          throw new Error('unsupported native file operation');
      }
      return JSON.stringify({ value });
    }
  };
}

/** Real model executes Office through the same Session permissions and execution ledger. */
export async function acceptMobileOffice({
  invoke,
  invokeNative,
  engine,
  binding,
  report,
  evidence,
  signal,
  lifecycle
}) {
  const materialPath = process.env.KEECO_ACCEPTANCE_OFFICE_MATERIAL;
  if (!materialPath) {
    throw new Error(
      'Set KEECO_ACCEPTANCE_OFFICE_MATERIAL to an authorized local requirements file.'
    );
  }
  const material = readFileSync(materialPath, 'utf8');
  const scenario = `请为 KeeCo 手机 Office 一期交付评审准备一套实际可用的办公材料。使用提供的真实需求和实施记录；未验收的事项必须明确标为待验证，禁止编造功耗、设备或测试结果。

交付三个原生文件：
1. Word《KeeCo手机Office一期验收方案》：范围与不做事项、用户操作路径、统一能力装配、功耗与后台策略、验收步骤与通过标准、当前问题与未完成项。包含正文段落与验收步骤表；以评审人员能直接执行为准，不要只生成标题。
2. Excel《KeeCo手机Office一期验收矩阵》：工作表“验收清单”至少15个真实测试项，列为场景、前置条件、操作、通过标准、当前证据、自动验证通过数(0/1)、设备实测通过数(0/1)。如未有当前证据，两个数都填0。末行必须使用真实SUM公式统计这两列，不能用文字或预填常数冒充公式。再建“设备实测”工作表，列出静置、Word阅读、Excel翻页、PPT预览、生成中切后台五种工况，电量/时长/温升测量值留空，说明采样步骤；不编造数值。
3. PPT《KeeCo手机Office一期交付评审》：6页，依次为本期目标、手机完整路径、共享能力装配、功耗与后台恢复、验证证据与当前缺口、交付前待办。使用清晰的原生标题/正文/表格或图示，不堆叠长段落。必须明确平板编辑后续再做，真机功耗未实测，当前不能宣称发布就绪。

你需要调用共享Office能力实际创建、写入、检查和导出上述三种文件。发现工具时使用 names:["office.use"] 精确加载，按 Word、Excel、PPT 顺序完成。按工具返回的实际schema使用参数；若请求失败，阅读错误并修正。完成后回读三个文件，核对Excel公式计算结果、PPT6页和Word正文。所有文件保持本机归属。本轮只授权这套材料的Office操作，不发送第三方。材料如下：

${material}`;
  writeFileSync(join(evidence, 'scenario.md'), scenario);
  const draft = await invoke('session.draft.create');
  const submitted = await invoke('session.input.submit', {
    submissionToken: draft.submissionToken,
    kind: 'advance',
    text: scenario
  });
  const deadline = Date.now() + 15 * 60_000;
  const approvals = new Set();
  report.office = { submitted, approvals: [], documents: [] };
  let settled;
  let lifecycleChecked = false;
  const trace = new Map();
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const run = binding.execute(
      "SELECT id FROM agent_runs WHERE json_extract(input, '$.sessionContext.sessionId')=? ORDER BY created_at DESC LIMIT 1",
      [submitted.sessionId]
    ).rows[0];
    if (run) {
      const pending = await invoke('run.approvals', { runId: run.id });
      for (const item of pending.items ?? pending.approvals ?? []) {
        if (!item.actionable || approvals.has(item.callId)) continue;
        assert.ok(/office/i.test(item.capabilityId), 'only Office authorization is allowed');
        await invoke('run.approval.decide', {
          runId: run.id,
          callId: item.callId,
          generation: item.generation,
          requestDigest: item.requestDigest,
          decision: 'approved'
        });
        approvals.add(item.callId);
        report.office.approvals.push({ callId: item.callId, capabilityId: item.capabilityId });
      }
    }
    let page = await invoke('session.events.poll', { sessionId: submitted.sessionId });
    const events = [...page.events];
    while (page.eventsPending) {
      page = await invoke('session.events.poll', {
        sessionId: submitted.sessionId,
        cursor: page.cursor,
        previewSeq: page.nextPreviewSeq
      });
      events.push(...page.events);
    }
    for (const event of events) trace.set(event.eventId ?? JSON.stringify(event), event);
    writeFileSync(
      join(evidence, 'session-events.json'),
      JSON.stringify([...trace.values()], null, 2)
    );
    const pendingModelCall = lifecycle?.pending() ?? -1;
    if (
      !lifecycleChecked &&
      pendingModelCall >= 0 &&
      binding.execute('SELECT DISTINCT document_id FROM document_revisions', []).rows.length > 0
    ) {
      lifecycleChecked = true;
      await lifecycle.suspend();
      const committed = binding.execute(
        'SELECT document_id,MAX(version) AS revision FROM document_revisions GROUP BY document_id ORDER BY document_id',
        []
      ).rows;
      report.office.background = {
        suspendedAt: new Date().toISOString(),
        committed,
        interruptedModelCall: pendingModelCall
      };
      // Real elapsed background time; no clock jump or invented model receipt.
      await new Promise((resolve) => setTimeout(resolve, 90_000));
      signal?.throwIfAborted();
      assert.deepEqual(
        binding.execute(
          'SELECT document_id,MAX(version) AS revision FROM document_revisions GROUP BY document_id ORDER BY document_id',
          []
        ).rows,
        committed
      );
      await lifecycle.resume();
      report.office.background.resumedAt = new Date().toISOString();
    }
    const registrationFailures = [...trace.values()].filter(
      (event) =>
        event.type === 'call.updated' &&
        event.payload?.status === 'failed' &&
        event.payload?.detail?.includes('capability_registration_changed')
    );
    assert.ok(
      registrationFailures.length < 2,
      'Repeated Office registration failure; stopped real model scenario, see session-events.json'
    );
    settled = events.find((event) => event.type === 'run.settled');
    if (settled) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.equal(settled?.payload.status, 'succeeded', JSON.stringify(settled));
  const rows = binding.execute('SELECT DISTINCT document_id FROM document_revisions', []).rows;
  for (const row of rows) {
    const document = await invoke('office.read', {
      operation: 'inspect',
      input: { documentId: row.document_id }
    });
    if (!['docx', 'xlsx', 'pptx'].includes(document.format)) continue;
    writeFileSync(
      join(evidence, 'inspect-' + document.format + '.json'),
      JSON.stringify(document, null, 2)
    );
    const inspection = document.result?.inspect;
    if (document.format === 'docx') {
      assert.ok(
        (inspection?.blocks?.length ?? 0) >= 12,
        'Word must contain a usable acceptance plan'
      );
      assert.match(JSON.stringify(inspection), /后台/);
      assert.match(JSON.stringify(inspection), /待|未/);
    }
    if (document.format === 'xlsx') {
      assert.ok(
        (inspection?.sheets?.length ?? 0) >= 2,
        'Excel must include the execution matrix and device measurement sheet'
      );
      const matrix = inspection.sheets.find((sheet) => sheet.name === '验收清单');
      assert.ok(
        matrix && matrix.rowCount >= 17,
        'matrix must retain at least 15 scenarios plus headers and summary'
      );
      assert.ok(
        matrix.cells.filter((cell) => /SUM/i.test(cell.formula ?? '')).length >= 2,
        'summary must contain actual SUM formulas'
      );
    }
    if (document.format === 'pptx')
      assert.equal(inspection?.slides?.length, 6, 'review deck must retain all six sections');
    const exported = await invoke('office.read', {
      operation: 'export',
      input: { documentId: row.document_id, targetVersion: document.version },
      requestKey: `acceptance-export-${document.format}`
    });
    const reader = await invoke('attachment.read.open', { id: exported.attachmentId });
    const chunks = [];
    let offset = 0;
    while (true) {
      const chunk = await invoke('attachment.read', { readId: reader.readId, offset });
      chunks.push(Buffer.from(chunk.data, 'base64'));
      if (chunk.done) break;
      offset = chunk.nextOffset;
    }
    const bytes = Buffer.concat(chunks);
    assert.equal(bytes.subarray(0, 2).toString(), 'PK');
    writeFileSync(join(evidence, `generated.${document.format}`), bytes);
    report.office.documents.push({
      documentId: document.documentId,
      version: document.version,
      format: document.format,
      attachmentId: exported.attachmentId,
      sizeBytes: bytes.length
    });
  }
  assert.deepEqual(report.office.documents.map((item) => item.format).sort(), [
    'docx',
    'pptx',
    'xlsx'
  ]);
  if (lifecycle)
    assert.ok(lifecycleChecked, 'suspend must occur during an actual Office model task');
  await acceptMobileOfficeReader({
    invoke: invokeNative,
    engine,
    documents: report.office.documents,
    evidence,
    report
  });
  report.checks.push(
    'actual mobile Session -> permission -> Office -> SQLite -> inspect/export for DOCX/XLSX/PPTX'
  );
}
