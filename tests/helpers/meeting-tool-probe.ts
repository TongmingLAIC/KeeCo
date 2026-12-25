import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { PgRunStore } from '@keeco/agent-runtime';
import { meetingTools } from '@keeco/plugins/meeting/tool-contract';
import type { Pool } from 'pg';
import { expect } from 'vitest';

const currentTools = Object.values(meetingTools);
const legacyTools = ['session.meeting.read', 'session.meeting.next', 'session.meeting.update'];
const wireName = (id: string) => id.replaceAll('.', '_');
const retiredNames = [...legacyTools, ...legacyTools.map(wireName)];
const discoveryId = 'meeting-contract-discovery';
const retiredDiscoveryId = 'meeting-contract-retired-discovery';
const refusalPrefix = 'meeting-contract-retired-';
const readId = 'meeting-contract-read';
const waitId = 'meeting-contract-wait';

type ModelRequest = {
  messages?: { role: string; tool_call_id?: string }[];
  tools?: { function: { name: string } }[];
};

const call = (id: string, name: string, args: object) => ({
  id,
  type: 'function' as const,
  function: { name, arguments: JSON.stringify(args) }
});

export function removedMeetingTool(name: string) {
  return /^session[._]meeting(?:[._]|$)/.test(name);
}

/** Exercise discovery and rejection before the ordinary organizer fixture writes notes. */
export function meetingToolProbeReply(body: ModelRequest, spelling: 'wire' | 'dotted') {
  if (!JSON.stringify(body.messages).includes('meeting.organize')) return undefined;
  const replies = new Set(
    body.messages?.filter((entry) => entry.role === 'tool').map((entry) => entry.tool_call_id)
  );
  const visible = new Set(body.tools?.map((entry) => entry.function.name));
  const offered = (id: string) => (visible.has(id) ? id : wireName(id));
  if (!replies.has(discoveryId))
    return {
      tool_calls: [
        call(discoveryId, offered('tools.load'), {
          module: 'meeting',
          names: currentTools,
          limit: 10
        })
      ]
    };
  if (!replies.has(retiredDiscoveryId))
    return {
      tool_calls: [call(retiredDiscoveryId, offered('tools.load'), { names: retiredNames })]
    };
  const pending = legacyTools.flatMap((tool, index) => {
    const name = spelling === 'wire' ? wireName(tool) : tool;
    const id = refusalPrefix + index;
    return replies.has(id) ? [] : [call(id, name, {})];
  });
  if (pending.length) return { tool_calls: pending };
  if (!replies.has(readId)) return { tool_calls: [call(readId, offered(meetingTools.read), {})] };
  if (!replies.has(waitId))
    return { tool_calls: [call(waitId, offered(meetingTools.wait), { after: 0 })] };
  return undefined;
}

export async function expectMeetingToolProbe(
  pool: Pool,
  runId: string,
  spelling: 'wire' | 'dotted'
) {
  const store = new PgRunStore(pool);
  const run = await store.getRun(runId);
  if (run?.executionKind !== 'harness') {
    const calls = await store.listCalls(runId);
    const byWireId = new Map(calls.map((entry) => [entry.input.toolCallId, entry]));
    const discovery = byWireId.get(discoveryId);
    expect(discovery).toMatchObject({ capabilityId: 'tools.load', status: 'succeeded' });
    expect([...(discovery?.result?.loadedTools as string[])].sort()).toEqual(
      [...currentTools].sort()
    );
    expect(byWireId.get(retiredDiscoveryId)).toMatchObject({
      capabilityId: 'tools.load',
      status: 'failed'
    });
    for (const [index, tool] of legacyTools.entries())
      expect(byWireId.get(refusalPrefix + index)).toMatchObject({
        capabilityId: spelling === 'wire' ? wireName(tool) : tool,
        status: 'failed',
        attemptCount: 0,
        approval: null,
        error: { code: 'tool_not_allowed' }
      });
    for (const id of currentTools)
      expect(
        calls.find((entry) => entry.capabilityId === id && entry.status === 'succeeded'),
        id + ' should have an authorized receipt'
      ).toBeDefined();
    return;
  }
  const calls = await new PgRunLedgerPort(pool).loadCorrelations(runId);
  const discovery = calls.find((entry) => entry.runtimeCallId === discoveryId);
  expect(discovery).toMatchObject({
    providerOrTool: 'tools.load',
    receipt: {
      outcome: 'succeeded',
      result: { value: { loadedTools: expect.arrayContaining(currentTools) } }
    }
  });
  const found = (discovery!.receipt!.result as { value: { loadedTools: string[] } }).value;
  expect([...found.loadedTools].sort()).toEqual([...currentTools].sort());
  expect(calls.find((entry) => entry.runtimeCallId === retiredDiscoveryId)).toMatchObject({
    providerOrTool: 'tools.load',
    receipt: { outcome: 'failed' }
  });
  const refusals = calls.filter(
    (entry) =>
      entry.runtimeCallId?.startsWith(refusalPrefix) && entry.runtimeCallId !== retiredDiscoveryId
  );
  expect(refusals).toHaveLength(legacyTools.length);
  for (const refusal of refusals) {
    expect(removedMeetingTool(refusal.providerOrTool)).toBe(true);
    expect(refusal).toMatchObject({
      intent: { notDispatched: true, schemaDigest: 'unavailable:not-dispatched' },
      receipt: {
        outcome: 'failed',
        result: { isError: true, error: { info: { code: 'UNKNOWN_TOOL' } } }
      }
    });
    expect(refusal.intent?.executionPin).toBeUndefined();
  }
  for (const id of currentTools) {
    const executed = calls.find((entry) => entry.intent?.executionPin?.capability === id);
    expect(executed, `${id} should have an authorized native receipt`).toMatchObject({
      providerOrTool: id,
      receipt: { outcome: 'succeeded', result: { isError: false } }
    });
    expect(executed?.intent?.notDispatched).toBeUndefined();
  }
}
