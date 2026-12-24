import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import NodePairingGuidePage from './NodePairingGuidePage';
import type { PairedNodeRow } from '@keeco/shared/api/interactions';

/**
 * 节点配对引导页（slice ③）—— 渲染契约：属主节点台账（含撤销事实）、
 * 签发表单（默认 browser+playwright；deviceId 空则省略；自定义 ttl）、
 * 配对码一次性展示（含节点侧命令与有效期）、模态确认撤销凭据、
 * 加载/写失败诚实呈现错误。
 */

const api = vi.hoisted(() => ({
  issue: vi.fn(),
  listNodes: vi.fn(),
  revoke: vi.fn()
}));

vi.mock('@keeco/shared/api/interactions', () => ({
  nodePairingApi: {
    issue: (...args: unknown[]) => api.issue(...args),
    listNodes: (...args: unknown[]) => api.listNodes(...args),
    revoke: (...args: unknown[]) => api.revoke(...args)
  }
}));

const NODE_ID = '0192f6a1-nnnn-7d4e-8a2c-4d5e6f7a8304';

const node = (overrides: Partial<PairedNodeRow> = {}): PairedNodeRow => ({
  nodeId: NODE_ID,
  deviceId: '0192f6a1-mmmm-7d4e-8a2c-4d5e6f7a8305',
  kinds: ['browser'],
  providers: ['playwright'],
  authorityDomain: 'keeco-local',
  revokedAt: null,
  revocationReason: null,
  ...overrides
});

const clickIssue = async (): Promise<void> => {
  fireEvent.click(screen.getByRole('button', { name: '签发配对码' }));
};

describe('TenantNodePairingGuidePage (slice ③ node pairing guide)', () => {
  afterEach(() => {
    cleanup();
    api.issue.mockReset();
    api.listNodes.mockReset();
    api.revoke.mockReset();
  });

  it('renders the account node ledger with live and revoked facts', async () => {
    api.listNodes.mockResolvedValue({
      nodes: [
        node(),
        node({
          nodeId: '0192f6a1-rrrr-7d4e-8a2c-4d5e6f7a8306',
          revokedAt: '2026-10-17T05:00:00Z',
          revocationReason: 'device_blocked'
        })
      ]
    });
    render(
      <MemoryRouter>
        <NodePairingGuidePage />
      </MemoryRouter>
    );
    await waitFor(() => expect(screen.getByText('生效')).toBeDefined());
    expect(screen.getByText('已撤销')).toBeDefined();
    expect(screen.getByText(/设备已被禁止访问/)).toBeDefined();
    expect(screen.queryByText(/device_blocked/)).toBeNull();
    const rows = screen.getAllByRole('button', { name: '查看详情' });
    expect(rows).toHaveLength(2);
    fireEvent.click(rows[1]!);
    expect(await screen.findByText('keeco-local')).toBeDefined();
    expect(screen.getByText('设备已被禁止访问')).toBeDefined();
    expect(screen.queryByText('撤销凭据')).toBeNull();
  });

  it('issues with the default scope, omits an empty deviceId, and shows the code once', async () => {
    api.listNodes.mockResolvedValue({ nodes: [] });
    api.issue.mockResolvedValue({ code: 'ABCD1234EFGH', expiresMs: Date.now() + 600_000 });
    render(
      <MemoryRouter>
        <NodePairingGuidePage />
      </MemoryRouter>
    );
    await waitFor(() => expect(api.listNodes).toHaveBeenCalled());
    await clickIssue();
    await clickIssue();
    await waitFor(() =>
      expect(api.issue).toHaveBeenCalledWith({
        kinds: ['browser'],
        providers: ['playwright'],
        ttlMs: 600_000
      })
    );
    expect(await screen.findByText('ABCD1234EFGH')).toBeDefined();
    expect(screen.getByText(/interaction-node pair --code ABCD1234EFGH/)).toBeDefined();
    expect(screen.getByText(/过期后需重新签发/)).toBeDefined();
    expect(document.querySelector('.keeco-qr')).not.toBeNull();
    expect(screen.getByRole('heading', { name: '配对码' })).toBeDefined();
    expect(screen.getByText('Playwright')).toBeDefined();
    expect(screen.getByText('新设备')).toBeDefined();
    api.listNodes.mockResolvedValueOnce({ nodes: [node()] });
    fireEvent.click(screen.getByRole('button', { name: '查看节点' }));
    expect(await screen.findByText('生效')).toBeDefined();
    expect(screen.queryByText('ABCD1234EFGH')).toBeNull();
    expect(document.querySelector('.keeco-qr')).toBeNull();
  });

  it('states the account, capability, driver and lifetime before issuing', async () => {
    api.listNodes.mockResolvedValue({ nodes: [] });
    render(
      <MemoryRouter>
        <NodePairingGuidePage />
      </MemoryRouter>
    );
    await waitFor(() => expect(api.listNodes).toHaveBeenCalled());
    await clickIssue();
    expect(screen.getAllByText('当前账号').length).toBeGreaterThan(0);
    const scope = within(screen.getByRole('region', { name: '相关信息' }));
    expect(scope.getByText('浏览器')).toBeDefined();
    expect(scope.getByText('Playwright')).toBeDefined();
    expect(scope.getByText('10 分钟')).toBeDefined();
    expect(scope.getByText('新设备')).toBeDefined();
    expect(scope.getByText('1 次')).toBeDefined();
    expect(screen.getByText(/配对码仅展示一次，离开后不可再次查看/)).toBeDefined();
  });

  it('passes a reused deviceId through when re-pairing a known device', async () => {
    api.listNodes.mockResolvedValue({ nodes: [] });
    api.issue.mockResolvedValue({ code: 'CODE9012WXYZ', expiresMs: Date.now() + 600_000 });
    render(
      <MemoryRouter>
        <NodePairingGuidePage />
      </MemoryRouter>
    );
    await waitFor(() => expect(api.listNodes).toHaveBeenCalled());
    await clickIssue();
    fireEvent.change(screen.getByLabelText('复用设备 ID（可选）'), {
      target: { value: ' 0192f6a1-0000-7000-8000-4d5e6f7a8305 ' }
    });
    await clickIssue();
    await waitFor(() =>
      expect(api.issue).toHaveBeenCalledWith({
        kinds: ['browser'],
        providers: ['playwright'],
        ttlMs: 600_000,
        deviceId: '0192f6a1-0000-7000-8000-4d5e6f7a8305'
      })
    );
  });

  it('revokes a live credential through the confirm modal with the audit reason', async () => {
    api.listNodes.mockResolvedValue({ nodes: [node()] });
    api.revoke.mockResolvedValue({ nodeId: NODE_ID, revoked: true });
    render(
      <MemoryRouter>
        <NodePairingGuidePage />
      </MemoryRouter>
    );
    await waitFor(() => expect(screen.getByText('生效')).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: '查看详情' }));
    fireEvent.click(await screen.findByRole('button', { name: '撤销凭据' }));
    await waitFor(() => expect(screen.getByText(/撤销浏览器节点 /)).toBeDefined());
    fireEvent.click(screen.getByText('确认撤销'));
    await waitFor(() =>
      expect(api.revoke).toHaveBeenCalledWith(NODE_ID, 'owner-revoked-from-console')
    );
    expect(await screen.findByText(/命令通道立即失效/)).toBeDefined();
  });

  it('opens a node detail that links to enterprise device registration', async () => {
    api.listNodes.mockResolvedValue({ nodes: [node()] });
    render(
      <MemoryRouter initialEntries={['/tenant/node-pairing?tid=t1']}>
        <NodePairingGuidePage />
      </MemoryRouter>
    );
    fireEvent.click(await screen.findByRole('button', { name: /^查看浏览器节点/ }));
    expect(await screen.findByText('节点详情')).toBeDefined();
    expect(screen.getAllByText(NODE_ID).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: '注册为企业共享设备' }).getAttribute('href')).toBe(
      `/tenant/interaction-devices?tid=t1&registerNode=${NODE_ID}`
    );
  });

  it('hides the revoke action for already-revoked nodes', async () => {
    api.listNodes.mockResolvedValue({
      nodes: [node({ revokedAt: '2026-10-17T05:00:00Z', revocationReason: 'owner-revoked' })]
    });
    render(
      <MemoryRouter>
        <NodePairingGuidePage />
      </MemoryRouter>
    );
    await waitFor(() => expect(screen.getByText('已撤销')).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: '查看详情' }));
    await screen.findByText('节点详情');
    expect(screen.queryByText('撤销凭据')).toBeNull();
  });

  it('shows the load failure honestly — never a fake ledger', async () => {
    api.listNodes.mockRejectedValue(new Error('account_resolution_required'));
    render(
      <MemoryRouter>
        <NodePairingGuidePage />
      </MemoryRouter>
    );
    await waitFor(() => expect(screen.getByText('无法加载节点台账')).toBeDefined());
    expect(screen.getByText(/account_resolution_required/)).toBeDefined();
    expect(screen.queryByText('生效')).toBeNull();
  });

  it('shows the issue failure honestly without revealing any code', async () => {
    api.listNodes.mockResolvedValue({ nodes: [] });
    api.issue.mockRejectedValue(new Error('配对码无效或已过期。'));
    render(
      <MemoryRouter>
        <NodePairingGuidePage />
      </MemoryRouter>
    );
    await waitFor(() => expect(api.listNodes).toHaveBeenCalled());
    await clickIssue();
    await clickIssue();
    await waitFor(() => expect(screen.getByText(/配对码无效或已过期/)).toBeDefined());
    expect(screen.queryByRole('region', { name: '配对码' })).toBeNull();
  });

  it('drops the pairing code and its QR when the issued lifetime ends', async () => {
    api.listNodes.mockResolvedValue({ nodes: [] });
    api.issue.mockResolvedValue({ code: 'ABCD1234EFGH', expiresMs: Date.now() });
    render(
      <MemoryRouter>
        <NodePairingGuidePage />
      </MemoryRouter>
    );
    await waitFor(() => expect(api.listNodes).toHaveBeenCalled());
    await clickIssue();
    await clickIssue();
    await waitFor(() => expect(screen.getByText('配对码已过期，请重新签发。')).toBeDefined());
    expect(screen.queryByText('ABCD1234EFGH')).toBeNull();
    expect(document.querySelector('.keeco-qr')).toBeNull();
  });
});
