import { expect, it } from 'vitest';
import { userPromptJsonl } from '../packages/genui/src/user-prompt.js';
import { validateA2uiJsonl } from '../packages/genui/src/a2ui.js';
it('admits the complete discovery surface with only a normal conversation input action', () => {
  expect(validateA2uiJsonl(userPromptJsonl('最近想腾时间做什么？', ['学摄影', '多运动']))).toEqual({
    eventNames: ['session.input']
  });
});

it('keeps the verified human identity and account proof when a surface submits a reply', async () => {
  const { createGenuiActionHandlers } = await import('@keeco/genui');
  const { vi } = await import('vitest');
  const submit = vi.fn().mockResolvedValue({ ok: true, inputId: 'input' });
  const accountAuthentication = { accountId: 'account', sessionId: 'login' };
  const handlers = createGenuiActionHandlers({
    sessions: { submit } as never,
    questions: {} as never,
    workspaceId: 'default'
  });
  const handler = handlers.get('session.input')!;
  await handler({
    actor: { type: 'human', id: 'person', authorityCeiling: { accountAuthentication } },
    tenantId: 'tenant',
    surfaceId: 'surface',
    sessionId: 'session',
    idempotencyKey: 'once',
    params: { text: '我喜欢摄影' }
  } as never);
  expect(submit.mock.calls[0]?.[1]).toMatchObject({
    type: 'service',
    authorityCeiling: {
      trigger: 'surface-response',
      accountAuthentication,
      onBehalfOf: { userId: 'person', source: 'http-session' }
    }
  });
  submit.mockClear();
  expect(
    await handler({
      actor: { type: 'service', id: 'robot' },
      params: { text: '我喜欢摄影' }
    } as never)
  ).toEqual({ error: 'human_response_required' });
  expect(submit).not.toHaveBeenCalled();
});
