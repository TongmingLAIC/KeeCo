import { expect, it } from 'vitest';
import {
  dataApprovalCallId,
  dataSessionOperations
} from '../packages/plugins/dist/modules/data/host/data-application-policy.js';
import { DATA_APPLICATION_PERMISSIONS } from '../packages/plugins/src/modules/data/application.js';
import { dataChatSchemas } from '@keeco/plugins/data';

it('uses the exact approved call ID without changing the native data receipt key', () => {
  for (const id of ['ingest', 'tool:ingest']) {
    const command = { callId: `tool:${id}`, attemptId: `tool:run:${id}` };
    expect(dataApprovalCallId(command, { ...command, runId: 'run' })).toBe(id);
    expect(command.callId).toBe(`tool:${id}`);
  }
});

it('rejects data approvals with a missing prefix, empty ID or unrelated dispatch', () => {
  const command = { callId: 'tool:ingest', attemptId: 'tool:run:ingest' };
  const invocation = { ...command, runId: 'run' };
  for (const [callId, attemptId] of [
    ['tool:', 'tool:run:'],
    ['evil:ingest', 'tool:run:ingest'],
    ['tool:tool:ingest', 'tool:run:ingest'],
    ['tool:ingest', 'tool:other:ingest']
  ] as const) {
    const forged = { callId, attemptId };
    expect(() => dataApprovalCallId(forged, { ...forged, runId: 'run' })).toThrow(
      'data_command_mismatch'
    );
  }
  expect(() => dataApprovalCallId(command, { ...invocation, callId: 'tool:other' })).toThrow(
    'data_command_mismatch'
  );
  expect(() => dataApprovalCallId(command, { ...invocation, attemptId: 'tool:run:other' })).toThrow(
    'data_command_mismatch'
  );
});

it('declares every executable data operation under the application policy', () => {
  expect([...DATA_APPLICATION_PERMISSIONS].sort()).toEqual(Object.keys(dataChatSchemas).sort());
});

it('keeps undeclared data tools discoverable without treating unset as an allow', () => {
  const state = new Map([
    ['data.read', { mode: 'unset', contexts: [{}] }],
    ['data.query', { mode: 'allow', contexts: [{}] }],
    ['data.remove', { mode: 'deny', contexts: [{}] }],
    ['data.ingest', { mode: 'unset', contexts: [] }]
  ]);
  expect(dataSessionOperations(state)).toEqual(['data.read', 'data.query']);
  expect(state.get('data.read')?.mode).toBe('unset');
});

it('does not expose unknown or missing capability contexts', () => {
  expect(
    dataSessionOperations(new Map([['data.unrecognized', { mode: 'allow', contexts: [{}] }]]))
  ).toEqual([]);
});
