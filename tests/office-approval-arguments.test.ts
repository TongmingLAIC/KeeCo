import { expect, it, vi } from 'vitest';
import type { RunRecord } from '@keeco/agent-runtime';
import { createRunToolApprovalPolicyCore } from '../packages/execution-plane/src/harness/approval-core.js';
import { permissionControl } from './helpers/permission-policy.js';

it.each(['office.inspect', 'office.use', 'office.startgeneration', 'office.create'])(
  'rejects invalid %s controls before permission offers and declarations',
  async (toolName) => {
    const run = {
      id: 'run',
      tenantId: 'tenant',
      status: 'running',
      barrier: { active: false },
      input: {},
      approvalPolicy: { mode: 'on_demand' }
    } as unknown as RunRecord;
    const offer = vi.fn();
    const waiver = vi.fn();
    const declareApplicationCall = vi.fn();
    const policy = createRunToolApprovalPolicyCore(
      { getRun: async () => run },
      { waiver },
      { offer, allows: vi.fn(), declareApplicationCall },
      undefined,
      permissionControl
    );
    const result = await policy({
      runId: run.id,
      tenantId: run.tenantId,
      capabilityId: toolName,
      toolName,
      arguments: {
        ...(toolName === 'office.use' ? { operation: 'inspect' } : {}),
        arguments:
          toolName === 'office.create'
            ? { title: '格式未指定' }
            : toolName === 'office.startgeneration'
              ? {
                  documentId: 'document',
                  outline: {
                    title: 'Draft',
                    pages: [{ title: 'One', purpose: 'Summary', layout: 'bullets' }]
                  }
                }
              : { documentId: 'document', sourceSearch: 'text', sourceOffset: 1 }
      },
      sideEffect: 'none',
      signal: new AbortController().signal
    });
    expect(result).toMatchObject({ kind: 'deny', info: { code: 'INVALID_ARGS' } });
    expect(offer).not.toHaveBeenCalled();
    expect(waiver).not.toHaveBeenCalled();
    expect(declareApplicationCall).not.toHaveBeenCalled();
  }
);
