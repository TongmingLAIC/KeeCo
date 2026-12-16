import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { internalTodoCreateSchema, personalTodoCreateSchema } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import {
  createPersonalTodoRoute,
  type PersonalTodoRouteContext,
  type PersonalTodoRoutePort
} from '../routes.js';

function fixture() {
  const fromMeeting = { sessionId: newEntityId(), meetingId: newEntityId(), revision: 4, index: 1 };
  const point = { text: '检查版本差异', owner: '小梁', due: '下周一', sources: [3, 7] };
  const create = vi.fn<PersonalTodoRoutePort['create']>();
  const context: PersonalTodoRouteContext = {
    createInput: internalTodoCreateSchema,
    admitted: async (_command, _body, action) =>
      action({
        create,
        get: vi.fn(),
        update: vi.fn(),
        list: vi.fn(),
        linked: vi.fn(),
        remove: vi.fn()
      }),
    fromMeeting: async (selection, consume) => {
      expect(selection).toEqual(fromMeeting);
      return consume(point, { revision: 2, index: 0 });
    }
  };
  const submit = (edits = {}) =>
    createPersonalTodoRoute.handler(context, {
      params: {},
      query: {},
      body: { fromMeeting, ...edits }
    });
  return { context, create, submit, fromMeeting, point };
}

it('keeps a legacy import personal, with no scheduled date even for a literal meeting date', async () => {
  const { create, submit, point } = fixture();
  point.due = '2026-11-20';
  await submit();
  const [input] = create.mock.calls[0]!;
  expect(personalTodoCreateSchema.parse(input)).toMatchObject({
    title: point.text,
    details: { due: null, people: [], subtasks: [], reminders: [] }
  });
});

it('keeps the authorized source and original action key across edits and retries', async () => {
  const { create, submit, fromMeeting } = fixture();
  const edits = {
    title: '  对比客户端配置  ',
    acceptance: '列出每个版本的差异',
    confirmedDue: { date: '2026-11-19', timeZone: 'Asia/Singapore' }
  };
  await submit(edits);
  await submit(edits);
  expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
  const [input, source] = create.mock.calls[0]!;
  expect(source).toEqual({ ...fromMeeting, originRevision: 2, originIndex: 0 });
  expect(personalTodoCreateSchema.parse(input)).toMatchObject({
    commandKey: `meeting-action:${fromMeeting.meetingId}:2:0`,
    title: '对比客户端配置',
    details: {
      description: '检查版本差异\n会议负责人：小梁\n会议期限：下周一\n转写：3、7',
      links: [{ kind: 'session', target: fromMeeting.sessionId }],
      due: { kind: 'date', value: '2026-11-19' },
      timeZone: 'Asia/Singapore',
      subtasks: [{ title: edits.acceptance, completed: false }],
      people: [],
      reminders: []
    }
  });
});

it('rejects invalid dates, assignment, forged evidence and unverified actions before writing', async () => {
  const { context, create, submit } = fixture();
  for (const edits of [
    { confirmedDue: { date: '2026-02-29', timeZone: 'Asia/Singapore' } },
    { confirmedDue: { date: '2026-11-11', timeZone: 'invalid' } },
    { members: [{ accountId: newEntityId(), role: 'assignee' }] },
    { owner: '小梁' },
    { sources: [2] },
    { title: '  ' },
    { acceptance: 'x'.repeat(501) }
  ])
    await expect(submit(edits)).rejects.toBeInstanceOf(z.ZodError);
  context.fromMeeting = async () => {
    throw new Error('stale selection');
  };
  await expect(submit({ title: '更新标题' })).rejects.toThrow('stale selection');
  expect(create).not.toHaveBeenCalled();
});
