import { SqliteDocumentStore } from '@keeco/document';
import type { startPersonalLocal } from '../../apps/api/src/local-entry.js';
import { codingDocumentApprovalAllowed } from './coding-operation-approvals.js';
import { localRunLedger } from '../../apps/api/src/local-run-ledger.js';

export const discussionMarker = '晨雾-37';
export const discussionText = `先讨论需求，不修改任何文件：我要修复项目的 mergeRanges。区间需要排序并合并重叠或相邻项，支持负数和空数组，不能修改输入数组或内部区间，返回的区间不能引用输入。只能修改 ranges.mjs，不能修改测试和说明，也不要提交 Git。请用两句话确认理解，并记住这份需求的校验标记是「${discussionMarker}」。`;
export const documentText =
  '请把刚才讨论的完整需求和校验标记整理为一个名叫「区间合并需求.txt」的文本办公文档，实际保存。只制作文档，暂不修改项目代码。完成后告诉我文档名称。';
export function mixedCodingObjective(documentId: string) {
  return `读取刚刚生成的区间合并需求文档（${documentId}），依照其中要求修复当前项目。先运行原有测试确认故障，修复后重跑测试并检查 Git 差异。不要修改测试和说明，不要提交 Git。完成时说明实际验证结果，并通过 agent.finish 的 goalCompletion 列明目标与调用依据。`;
}

type ApiCall = <T>(
  method: 'GET' | 'POST',
  url: string,
  payload?: object,
  expected?: number
) => Promise<T>;
export type PreludeStage = {
  name: string;
  sessionId: string;
  runId: string | null;
  status: string;
  pendingApprovals: { capability: string; actionable: boolean }[];
  approvedOperations: { capability: string }[];
  tools: {
    name: string;
    outcome: string | null;
    reason: string | null;
    operation: string | null;
  }[];
};
type Version = { documentId: string; version: number; digest: string };
function versionOf(value: unknown): Version | undefined {
  if (typeof value === 'string') {
    try {
      return versionOf(JSON.parse(value));
    } catch {
      return;
    }
  }
  if (!value || typeof value !== 'object') return;
  const row = value as Record<string, unknown>;
  if (
    typeof row.documentId === 'string' &&
    typeof row.version === 'number' &&
    typeof row.digest === 'string'
  )
    return row as Version;
  for (const child of Object.values(row)) {
    const found = versionOf(child);
    if (found) return found;
  }
}

// This helper submits ordinary shared-session inputs. It never chooses model tools
// or injects Office results; only the isolated verifier reads the resulting ledger.
export async function runCodingSessionPrelude(options: {
  host: Awaited<ReturnType<typeof startPersonalLocal>>;
  call: ApiCall;
  projectId: string;
  modelId: string;
  actor: { tenantId: string; userId: string };
  stages: PreludeStage[];
  runIds: Set<string>;
  onSession: (sessionId: string) => void;
  check: (name: string, passed: boolean) => void;
  signal?: AbortSignal;
  turnTimeoutMs?: number;
  projectUnchanged: () => Promise<boolean>;
}) {
  const { call, host, check } = options;
  const ledger = localRunLedger(host.runtime.context.sqliteDatabase);
  let sessionId: string | undefined;
  let document: Version | undefined;
  for (const [name, text, taskMode] of [
    ['discussion', discussionText, 'ask'],
    ['document', documentText, 'execute']
  ] as const) {
    const draft = await call<{ submissionToken: string }>(
      'POST',
      '/api/v1/session-drafts',
      {},
      201
    );
    const turn = await call<{ sessionId: string }>(
      'POST',
      '/api/v1/session-inputs',
      {
        submissionToken: draft.submissionToken,
        ...(sessionId ? { sessionId } : { projectId: options.projectId }),
        kind: 'advance',
        text,
        modelId: options.modelId,
        executionOptions: { taskMode, approvalMode: 'on_demand' }
      },
      202
    );
    check(`${name} stays in the original session`, !sessionId || sessionId === turn.sessionId);
    sessionId = turn.sessionId;
    options.onSession(sessionId);
    const stage: PreludeStage = {
      name,
      sessionId,
      runId: null,
      status: 'pending',
      tools: [],
      pendingApprovals: [],
      approvedOperations: []
    };
    options.stages.push(stage);
    const previousRuns = new Set(options.runIds);
    const deadline = Date.now() + (options.turnTimeoutMs ?? 180000);
    console.log(`Mixed session: ${name}`);
    while (Date.now() < deadline) {
      options.signal?.throwIfAborted();
      const rows = (
        await host.runtime.context.sqliteDatabase.query(
          'SELECT id FROM agent_runs WHERE session_id=? ORDER BY created_at DESC',
          [sessionId]
        )
      ).rows;
      const id = rows.map((row) => String(row.id)).find((id) => !previousRuns.has(id));
      if (id) {
        options.runIds.add(id);
        stage.runId = id;
        const run = await host.runs!.store.getRun(id);
        stage.status = run?.status ?? 'missing';
        if (['succeeded', 'failed', 'canceled'].includes(stage.status)) break;
        if (name === 'document') {
          // Scope the review to the successful create receipt from this run,
          // never a document ID supplied by model text or a different session.
          const created = (await ledger.loadCorrelations(id)).find((row) => {
            const input = row.intent?.arguments;
            const args = input?.arguments;
            return (
              row.kind === 'tool' &&
              row.providerOrTool === 'office.use' &&
              row.receipt?.outcome === 'succeeded' &&
              input?.operation === 'create' &&
              args &&
              typeof args === 'object' &&
              !Array.isArray(args) &&
              (args as Record<string, unknown>).title === '区间合并需求.txt' &&
              (args as Record<string, unknown>).format === 'text'
            );
          });
          const createdId = created ? versionOf(created.receipt)?.documentId : undefined;
          if (createdId) {
            const { approvals } = await call<{
              approvals: {
                callId: string;
                capabilityId: string;
                arguments: unknown;
                requestDigest: string;
                status: string;
                actionable: boolean;
              }[];
            }>('GET', `/api/v1/runs/${id}/approvals`);
            for (const approval of approvals) {
              if (
                approval.status !== 'pending' ||
                !approval.actionable ||
                !codingDocumentApprovalAllowed(approval.capabilityId, approval.arguments, createdId)
              )
                continue;
              await call('POST', `/api/v1/runs/${id}/approvals/${approval.callId}`, {
                requestDigest: approval.requestDigest,
                decision: 'approved'
              });
              stage.approvedOperations.push({ capability: approval.capabilityId });
            }
          }
        }
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    if (stage.runId) {
      const { approvals } = await call<{
        approvals: { capabilityId: string; status: string; actionable: boolean }[];
      }>('GET', `/api/v1/runs/${stage.runId}/approvals`);
      stage.pendingApprovals = approvals
        .filter((approval) => approval.status === 'pending')
        .map((approval) => ({
          capability: approval.capabilityId,
          actionable: approval.actionable
        }));
      const calls = await ledger.loadCorrelations(stage.runId);
      const toolCalls = calls.filter((row) => row.kind === 'tool');
      stage.tools = toolCalls.map((row) => ({
        name: row.providerOrTool,
        outcome: row.receipt?.outcome ?? null,
        reason: row.receipt?.outcome === 'failed' ? (row.receipt.reason ?? null) : null,
        operation:
          typeof row.intent?.arguments.operation === 'string'
            ? row.intent.arguments.operation
            : null
      }));
      for (const row of toolCalls) {
        if (row.providerOrTool === 'office.use' && row.receipt?.outcome === 'succeeded')
          document = versionOf(row.receipt) ?? document;
      }
    }
    check(`${name} completed`, stage.status === 'succeeded');
    check(`${name} preserved project files`, await options.projectUnchanged());
    if (name === 'discussion')
      check(
        'discussion did not invoke editing or execution tools',
        stage.tools.every(
          (row) => !['office.use', 'workspace.files.edit', 'project.process.run'].includes(row.name)
        )
      );
  }
  check('Office created a persisted document', Boolean(document && document.version >= 2));
  const saved = await new SqliteDocumentStore(host.runtime.context.sqliteDatabase).readDocument(
    options.actor,
    document!.documentId,
    document!.version
  );
  const content = Buffer.from(saved.content).toString('utf8');
  check(
    'Office retained previous-turn marker and implementation constraint',
    content.includes(discussionMarker) && content.includes('ranges.mjs')
  );
  return { sessionId: sessionId!, document: document! };
}
