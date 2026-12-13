import { expect, it } from 'vitest';
import { authorizeMeetingResearch } from '@keeco/agent-runtime';
import {
  emptyMeetingDraft,
  type SessionMeeting,
  type MeetingResearchBasis
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';

it('fences source updates, revocation, identity changes and malformed authority in both adapter encodings', async () => {
  for (const encoded of [false, true]) {
    const accountId = newEntityId(),
      sessionId = newEntityId();
    let meeting: SessionMeeting = {
      ...emptyMeetingDraft(),
      id: newEntityId(),
      sessionId,
      status: 'ended',
      createdAt: '',
      updatedAt: '',
      analysis: 'idle',
      error: '',
      audioIds: [],
      feedback: [],
      sources: [{ position: 1, text: '尚无依据', elapsedMs: 0 }],
      finalized: true,
      revision: 1,
      processedThrough: 1,
      research: { enabled: true, epoch: 1 }
    };
    let basis: unknown = {
      accountId,
      meetingId: meeting.id,
      revision: 1,
      through: 1,
      epoch: 1
    } satisfies MeetingResearchBasis;
    let storedAccount = accountId;
    const query = async (sql: string) =>
      sql.includes('session_inputs')
        ? [
            {
              actor_type: 'service',
              actor_id: 'meeting-research',
              research_stamp: JSON.stringify(basis)
            }
          ]
        : sql.includes('session_meeting_sources')
          ? [{ source_count: meeting.sources.length }]
          : [{ owner_id: storedAccount, body: encoded ? JSON.stringify(meeting) : meeting }];
    const allowed = () => authorizeMeetingResearch(query, 'account', sessionId, 1, 'ask');
    expect(await allowed()).toBe(true);
    const original = structuredClone(meeting);
    for (const changed of [
      { ...original, status: 'recording' as const },
      { ...original, revision: 2 },
      { ...original, finalized: false },
      { ...original, research: { enabled: false, epoch: 2 } },
      { ...original, research: { enabled: true, epoch: 3 } },
      { ...original, sources: [...original.sources, { position: 2, text: '已解决', elapsedMs: 1 }] }
    ]) {
      meeting = changed;
      expect(await allowed()).toBe(false);
    }
    meeting = original;
    storedAccount = newEntityId();
    expect(await allowed()).toBe(false);
    storedAccount = accountId;
    expect(await authorizeMeetingResearch(query, 'account', sessionId, 1, 'execute')).toBe(false);
    basis = undefined;
    expect(await allowed()).toBe(false);
    basis = {};
    expect(await allowed()).toBe(false);
  }
});

it('does not require a meeting table for ordinary sessions', async () => {
  let calls = 0;
  expect(
    await authorizeMeetingResearch(
      async () => {
        calls++;
        if (calls > 1) throw Error('meeting table must not be read');
        return [{ actor_type: 'human', actor_id: newEntityId(), research_stamp: null }];
      },
      'owner',
      newEntityId(),
      1,
      'execute'
    )
  ).toBe(true);
  expect(calls).toBe(1);
});

it('accepts a basis only in the id space the host states, whatever columns the row carries', async () => {
  const stored = newEntityId(),
    legacyAccount = newEntityId(),
    stranger = newEntityId(),
    sessionId = newEntityId();
  const meeting: SessionMeeting = {
    ...emptyMeetingDraft(),
    id: newEntityId(),
    sessionId,
    status: 'ended',
    createdAt: '',
    updatedAt: '',
    analysis: 'idle',
    error: '',
    audioIds: [],
    feedback: [],
    sources: [{ position: 1, text: '尚无依据', elapsedMs: 0 }],
    finalized: true,
    revision: 1,
    processedThrough: 1,
    research: { enabled: true, epoch: 1 }
  };
  const fields = { meetingId: meeting.id, revision: 1, through: 1, epoch: 1 };
  const decide = async (
    subjects: 'account' | 'owner',
    basis: MeetingResearchBasis,
    row: Record<string, unknown> = { owner_id: stored },
    legacyTable = true
  ) =>
    authorizeMeetingResearch(
      async (sql, values) => {
        if (sql.includes('session_inputs'))
          return [
            {
              actor_type: 'service',
              actor_id: 'meeting-research',
              research_stamp: JSON.stringify(basis)
            }
          ];
        if (sql.includes('session_meeting_sources')) return [{ source_count: 1 }];
        if (sql.includes('host_owner_legacy_accounts')) {
          if (!legacyTable) throw new Error('relation "host_owner_legacy_accounts" does not exist');
          return values[0] === stored && values[1] === legacyAccount
            ? [{ account_id: legacyAccount }]
            : [];
        }
        return [{ ...row, body: meeting }];
      },
      subjects,
      sessionId,
      1,
      'ask'
    );

  // The Web host: the column holds accounts and no local-owner table exists.
  expect(await decide('account', { accountId: stored, ...fields }, undefined, false)).toBe(true);
  expect(
    await decide(
      'account',
      { accountId: stored, ...fields },
      { owner_id: stored, account_id: stored },
      false
    )
  ).toBe(true);
  expect(await decide('account', { accountId: stranger, ...fields }, undefined, false)).toBe(false);
  expect(await decide('account', { ownerId: stored, ...fields }, undefined, false)).toBe(false);
  expect(await decide('account', { accountId: legacyAccount, ...fields })).toBe(false);

  // A personal host: the column holds local owners; an account is accepted only as the one it was rekeyed from.
  expect(await decide('owner', { ownerId: stored, ...fields })).toBe(true);
  expect(await decide('owner', { ownerId: stranger, ...fields })).toBe(false);
  expect(await decide('owner', { accountId: legacyAccount, ...fields })).toBe(true);
  expect(await decide('owner', { accountId: stored, ...fields })).toBe(false);
  expect(await decide('owner', { accountId: stranger, ...fields })).toBe(false);

  // No resolvable owner: refused in either space, even when another id column matches.
  for (const subjects of ['account', 'owner'] as const)
    for (const row of [{}, { owner_id: null }, { account_id: stored }, { owner_id: 7 }])
      for (const basis of [
        { accountId: stored, ...fields },
        { ownerId: stored, ...fields }
      ])
        expect(await decide(subjects, basis, row)).toBe(false);
});
