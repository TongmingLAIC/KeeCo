import { allowedSessionApplication } from './helpers/session-application.js';
import { expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { newEntityId } from '@keeco/ids';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  InMemorySessionAdmission,
  SessionService,
  type SessionExecutionPort
} from '@keeco/session';
import { registerSessionRoutes } from '../apps/api/src/sessions.js';

it('admits selected skills once while preserving the user message and attachments', async () => {
  const tenant = 'skill-pins-test';
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const preflight = vi.fn<SessionExecutionPort['preflight']>().mockResolvedValue({ ok: true });
  const submitRun = vi
    .fn<SessionExecutionPort['submitRun']>()
    .mockResolvedValue({ outcome: 'created', runId: 'run-pins' });
  const app = Fastify();
  registerSessionRoutes(app, {
    application: allowedSessionApplication,
    service: new SessionService({
      store,
      admission,
      execution: { preflight, submitRun, cancelRun: async () => true }
    }),
    store,
    admission,
    workspaceId: 'ws',
    resolveActor: () => ({ tenantId: tenant, userId: 'user' })
  });
  try {
    const skills = Array.from({ length: 3 }, () => ({
      skillId: newEntityId(),
      revisionId: newEntityId()
    }));
    const token = (await app.inject({ method: 'POST', url: '/api/v1/session-drafts' })).json()
      .submissionToken;
    const body = {
      submissionToken: token,
      kind: 'advance',
      text: '比较这三篇论文的方法',
      skills,
      attachmentVersionIds: ['uploaded-paper']
    };
    const submit = (payload: object) =>
      app.inject({ method: 'POST', url: '/api/v1/session-inputs', payload });
    const response = await submit(body);
    expect(response.statusCode, response.body).toBe(202);
    const result = response.json();
    expect(preflight).toHaveBeenCalledWith(expect.objectContaining({ prompt: body.text, skills }));
    expect(preflight.mock.calls[0]?.[0]).not.toHaveProperty('plugins');
    expect(submitRun).toHaveBeenCalledWith(expect.objectContaining({ prompt: body.text }));
    const input = await admission.getInput({ tenantId: tenant }, result.sessionId, result.inputId);
    expect(input?.content).toEqual({ text: body.text });
    expect(input?.attachmentVersionIds).toEqual(['uploaded-paper']);
    const replay = await submit(body);
    expect(replay.statusCode).toBe(202);
    expect(replay.json().inputId).toBe(result.inputId);
    expect(submitRun).toHaveBeenCalledOnce();
    expect((await submit({ ...body, skills: skills.slice(1) })).statusCode).toBe(409);
  } finally {
    await app.close();
  }
});
