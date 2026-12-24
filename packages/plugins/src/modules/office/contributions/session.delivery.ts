import type { RunStore } from '@keeco/agent-runtime';
import type { StorageEngine } from '@keeco/storage/driver';
import type { DeliveryCheck } from '../../../composition/session-delivery.js';
import { authorizeOfficeUse } from '../session-tool.js';
import { OFFICE_COMMITTED_RECEIPT_OPERATIONS } from '../host/history-tools.js';
import { openOfficeDeliverables } from '../host/deliverables.js';

const OFFICE_TOOLS = [
  'office.use',
  ...OFFICE_COMMITTED_RECEIPT_OPERATIONS.map((operation) => `office.${operation}`)
];
const OFFICE_WRITES = OFFICE_TOOLS.filter(
  (tool) => !['office.open', 'office.inspect', 'office.render', 'office.export'].includes(tool)
);

const pageList = (pages: readonly number[]) =>
  pages.length > 12 ? `${pages.slice(0, 12).join('、')} 等 ${pages.length}` : pages.join('、');

export function officeDeliveryCheck(
  runs: Pick<RunStore, 'listNativeToolResults'>,
  engine: StorageEngine
): DeliveryCheck {
  return async (run) => {
    const principal = run.input.principal;
    if (
      principal?.subject.kind !== 'user' ||
      !(await runs.listNativeToolResults?.(run.id, OFFICE_WRITES))?.length
    )
      return [];
    const scopes = await authorizeOfficeUse(engine, {
      runId: run.id,
      principal: {
        tenantId: run.tenantId,
        workspaceId: run.workspaceId,
        subjectId: principal.subject.id,
        subjectKind: 'user'
      }
    });
    // A selection grant ends with its write, so the saved document can no longer be read.
    if (!scopes || scopes.length) return [];
    const calls = (await runs.listNativeToolResults?.(run.id, OFFICE_TOOLS)) ?? [];
    return openOfficeDeliverables(calls).map((item) => ({
      subject: item.documentId,
      revision: String(item.version),
      text: [
        `《${item.name || item.documentId}》第 ${item.version} 版（documentId: ${item.documentId}）`,
        ...(item.generation
          ? [`大纲 ${item.generation.total} 页，已生成 ${item.generation.completed} 页`]
          : []),
        ...(item.pages.length
          ? [`第 ${pageList(item.pages)} 页生成后还没有用 office.render 查看`]
          : []),
        ...(item.uninspected ? ['最近一次修改后还没有用 office.inspect 核对'] : [])
      ].join('；')
    }));
  };
}

export default { order: 0, value: officeDeliveryCheck };
