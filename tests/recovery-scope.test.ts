import { expect, it } from 'vitest';
import { Session, SessionId } from '@keeco/harness/runtime/session';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId
} from '@keeco/harness/runtime/types';
import { recoveryScope } from '../packages/execution-plane/src/harness/recovery-scope.js';

const target = (capability: string, operation?: string) => ({
  executionPin: { capability, ...(operation ? { operation } : {}) }
});
const lookup = (name: string) =>
  name === 'remote.lookup' ? target('mcp.remote', 'lookup') : target(name);

function turn(attachment = false) {
  const session = Session.create(SessionId('recovery'));
  session.append('turn/start', { turn: 1 });
  const source = { kind: 'attachment' as const, attachmentId: 'file', mediaType: 'text/plain' };
  const context: NonNullable<Parameters<typeof recoveryScope>[0]> = {
    sessionId: session.id,
    policyRevision: 1,
    sourceInputSeq: 1,
    digest: 'input',
    sections: [
      { role: 'input', text: 'Read', inputId: 'current' },
      {
        role: 'input',
        text: 'data',
        inputId: attachment ? 'current' : 'prior',
        contentParts: [{ type: 'text', text: 'data', source }]
      }
    ]
  };
  let step = 0;
  function record(name: string, outcome: 'error' | 'denied' | 'ok') {
    const key = { turn: 1, step: ++step };
    const id = ToolCallId(String(step));
    session.append('step/start', key);
    const message = createAssistantMessage({
      source: { provider: 'test', model: 'test' },
      content: [{ type: 'tool-call', id, name, arguments: '{}' }]
    });
    session.append('assistant/message', { ...key, stream: [], message }, { surfaceOp: 'append' });
    session.append('tool/call', { ...key, callId: id, name, arguments: '{}' });
    const error = {
      name: 'CapabilityPolicyError',
      code: 'CAPABILITY_RESOURCE_SCOPE_DENIED',
      denialBoundary: 'resource'
    };
    const result = createToolResultMessage({
      callId: id,
      isError: outcome !== 'ok',
      content: [{ type: 'text', text: outcome }]
    });
    session.append(
      'tool/result',
      { ...key, ...(outcome === 'denied' ? { error } : {}), message: result },
      { surfaceOp: 'append' }
    );
    session.append('step/end', key);
  }
  return { session, record, scope: () => recoveryScope(context, session.workingEvents(), lookup) };
}

it('keeps attachment recovery within the original operation and safe session controls', () => {
  const { record, scope } = turn(true);
  record('session.attachment.read', 'error');
  record('tools.load', 'ok');
  const allows = scope()!;
  for (const name of ['tools.load', 'agent.finish', 'session.question', 'session.attachment.read'])
    expect(allows(target(name)), name).toBe(true);
  for (const name of ['shell.run', 'web.fetch', 'session.delegate', 'agent.executePlan'])
    expect(allows(target(name)), name).toBe(false);
  expect(allows(undefined)).toBe(false);
  record('session.attachment.read', 'ok');
  expect(scope()).toBeUndefined();
});

it('contains repeated failed operations across steps without treating a prior attachment as current', () => {
  const { record, scope } = turn();
  record('files.read', 'error');
  expect(scope()).toBeUndefined();
  record('files.read', 'error');
  expect(scope()!(target('files.read'))).toBe(true);
  expect(scope()!(target('shell.run'))).toBe(false);
});

it('keeps a policy refusal until new user input, even without a current attachment', () => {
  const { session, record, scope } = turn();
  record('session.resource.read', 'denied');
  record('agent.result', 'ok');
  expect(scope()!(target('shell.run'))).toBe(false);
  expect(scope()!(target('session.delegate'))).toBe(false);
  session.append(
    'user/message',
    createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Select another resource' }]
    }),
    { surfaceOp: 'append' }
  );
  expect(scope()).toBeUndefined();
});

it('does not infer permission for another operation on the same connector', () => {
  const { record, scope } = turn(true);
  record('remote.lookup', 'error');
  expect(scope()!(lookup('remote.lookup'))).toBe(true);
  expect(scope()!(target('mcp.remote', 'write'))).toBe(false);
  record('remote.lookup', 'denied');
  expect(scope()!(target('mcp.remote', 'write'))).toBe(false);
});
