import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { App } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { i18n } from '@keeco/shared/i18n';
import type { PeerConnectionView, PeerSessionDirectoryGroup } from '@keeco/contracts';
import { MobilePeerDetails } from './MobilePeerDetails';

function pairWith(
  state: 'connecting' | 'connected' | 'unavailable' | 'blocked'
): PeerConnectionView {
  return {
    id: 'pair',
    peerDeviceId: 'device',
    label: '办公室电脑',
    fingerprint: 'fp',
    state: 'paired',
    acknowledged: true,
    revocationPending: false,
    endpoint: '10.0.0.2:5000',
    direction: 'outgoing',
    connection: {
      state,
      path: 'lan',
      observedAt: '2026-12-18T10:00:00.000Z',
      error: state === 'blocked' ? 'peer_not_authorized' : null
    },
    grants: []
  } as PeerConnectionView;
}

function renderDetails(pair: PeerConnectionView) {
  return render(
    <App>
      <MemoryRouter>
        <MobilePeerDetails
          pair={pair}
          disabled={false}
          onCheck={() => {}}
          onDisconnect={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>
    </App>
  );
}

afterEach(async () => {
  await act(() => i18n.changeLanguage('zh-CN'));
});

it('surfaces a blocked connection state instead of the last successful path', () => {
  renderDetails(pairWith('blocked'));
  // The connection is blocked, so the detail must not keep claiming it was
  // recently reached over the local network.
  expect(screen.getByText(/连接已停止，请检查身份或访问权限/)).toBeTruthy();
  expect(screen.queryByText('最近通过附近网络访问')).toBeNull();
});

it('names the specific reason a blocked connection carries', () => {
  renderDetails(pairWith('blocked'));
  // connection.error holds a peer error code (here peer_not_authorized); the
  // generic state sentence alone hides which identity/authorization step failed.
  expect(screen.getByText(/设备未配对或已撤销/)).toBeTruthy();
});

it('surfaces an unreachable connection state', () => {
  renderDetails(pairWith('unavailable'));
  expect(screen.getByText('暂时无法连接，可重试检查连接')).toBeTruthy();
});

it('keeps the last successful path when the connection is healthy', () => {
  renderDetails(pairWith('connected'));
  expect(screen.getByText('最近通过附近网络访问')).toBeTruthy();
});

function renderNetwork(pair: PeerConnectionView) {
  return render(
    <App>
      <MemoryRouter>
        <MobilePeerDetails
          pair={pair}
          disabled={false}
          onCheck={() => {}}
          onDisconnect={() => {}}
          onNetwork={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>
    </App>
  );
}

it('names the cross-network connection mode the desktop shows', () => {
  const direct = pairWith('connected');
  direct.connectionMode = 'direct-preferred';
  direct.networkAutoRenew = true;
  const { unmount } = renderNetwork(direct);
  // The desktop grant row distinguishes 自动直连 from 通过连接服务 from the same
  // connectionMode; the phone must not leave the reader guessing which path.
  expect(screen.getByText(/自动直连/)).toBeTruthy();
  unmount();
  const relay = pairWith('connected');
  relay.connectionMode = 'relay-only';
  relay.networkAutoRenew = true;
  renderNetwork(relay);
  expect(screen.getByText(/通过连接服务/)).toBeTruthy();
});

it('keeps each shared grant’s expiry on the phone, matching the desktop grant list', () => {
  const pair = pairWith('connected');
  pair.grants = [
    {
      id: 'grant',
      pairingId: 'pair',
      resourceId: 'resource',
      action: 'session.access',
      purpose: '共享会话',
      expiresAt: '2026-12-25T10:00:00.000Z',
      revision: 1,
      revoked: false,
      session: { sessionIds: ['session'], actions: ['input.submit'] }
    } as PeerConnectionView['grants'][number]
  ];
  const group: PeerSessionDirectoryGroup = {
    deviceId: 'device',
    pairingId: 'pair',
    label: '办公室电脑',
    state: 'available',
    sessions: [
      {
        id: 'session',
        title: '周报',
        grantId: 'grant',
        actions: ['input.submit']
      }
    ]
  };
  render(
    <App>
      <MemoryRouter>
        <MobilePeerDetails
          pair={pair}
          group={group}
          disabled={false}
          onCheck={() => {}}
          onDisconnect={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>
    </App>
  );
  // The desktop grant list shows when a shared grant expires; the phone must
  // keep that fact instead of showing only its action list.
  expect(screen.getByText(/有效至/)).toBeTruthy();
});
