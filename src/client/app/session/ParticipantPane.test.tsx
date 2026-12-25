import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import ParticipantPane from './ParticipantPane';

const roster = vi.hoisted(() => ({
  members: [{ principalType: 'human', principalId: 'self', status: 'active', role: 'owner' }]
}));

vi.mock('./SessionAccess', () => ({
  useSessionApi: () => ({
    listSessionMembers: async () => ({ members: roster.members })
  }),
  useRemoteSession: () => false
}));

it('names non-active member statuses in the UI language instead of showing raw codes', async () => {
  roster.members = [
    { principalType: 'human', principalId: 'self', status: 'active', role: 'owner' },
    { principalType: 'human', principalId: 'invitee1234', status: 'invited', role: 'editor' },
    { principalType: 'human', principalId: 'gone5678', status: 'removed', role: 'viewer' }
  ];
  render(<ParticipantPane sessionId="roster" role="owner" />);
  expect(await screen.findByText(/· 已邀请/)).toBeTruthy();
  expect(screen.getByText(/· 已移除/)).toBeTruthy();
  expect(screen.queryByText(/invited|removed/)).toBeNull();
  roster.members = [
    { principalType: 'human', principalId: 'self', status: 'active', role: 'owner' }
  ];
});

it('lets a solo owner leave a session note and hides the action for a viewer', async () => {
  const view = render(
    <ParticipantPane sessionId="solo" role="owner" policyRevision={1} allowNotes />
  );
  expect(await screen.findByRole('textbox', { name: '给会话参与方留言' })).toBeTruthy();
  view.rerender(<ParticipantPane sessionId="solo" role="viewer" policyRevision={1} allowNotes />);
  expect(screen.queryByRole('textbox', { name: '给会话参与方留言' })).toBeNull();
});

it('names an unknown member role in Chinese instead of leaking the raw code', async () => {
  roster.members = [
    { principalType: 'human', principalId: 'self', status: 'active', role: 'future_role' }
  ];
  render(<ParticipantPane sessionId="roster" role="future_role" />);
  expect(screen.getByText('我的角色：其他角色')).toBeTruthy();
  expect(await screen.findByText(/· 其他角色/)).toBeTruthy();
  expect(screen.queryByText(/future_role/)).toBeNull();
  roster.members = [
    { principalType: 'human', principalId: 'self', status: 'active', role: 'owner' }
  ];
});
