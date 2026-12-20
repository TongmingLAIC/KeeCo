import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { ConnectionTopologyGraph } from './ConnectionTopologyGraph';
import { EnterpriseSupply } from './EnterpriseSupply';

it('shows supplier categories directly and lets them receive Space with the graph open', () => {
  const suppliers = [
    { id: 'research', name: '研发中心', kind: 'organization' },
    { id: 'finance', name: '财务中心', kind: 'organization' }
  ];
  render(
    <>
      <ConnectionTopologyGraph
        current={{ id: 'device', name: '我的电脑', kind: 'device', role: 'current' }}
        neighbors={[]}
        selection={null}
        onSelect={() => {}}
      />
      <EnterpriseSupply
        language="zh-CN"
        recipient="我的电脑"
        sources={suppliers.map((source) => ({
          connection: {
            id: source.id,
            accountId: 'account',
            deviceId: 'device',
            baseUrl: 'https://enterprise.example',
            state: 'connected',
            availability: 'available'
          },
          status: 'ready',
          catalog: { models: [{ id: 'model', name: `${source.name}模型`, source }], agents: [] }
        }))}
      />
    </>
  );

  const supply = screen.getByRole('region', { name: '资源供给' });
  expect(within(supply).getByText('可用 2 项')).toBeTruthy();
  expect(
    within(supply)
      .getAllByRole('heading', { level: 4 })
      .map((heading) => heading.textContent)
  ).toEqual(['研发中心 向 我的电脑 提供', '财务中心 向 我的电脑 提供']);
  const modelRows = within(supply).getAllByLabelText('模型 · 1 项');
  expect(modelRows).toHaveLength(2);
  expect(fireEvent.keyDown(modelRows[0]!, { key: ' ', code: 'Space' })).toBe(true);
  expect(supply.querySelectorAll('details')).toHaveLength(2);
});

it('names the provider behind each supplied resource', () => {
  const source = { id: 'research', name: '研发中心', kind: 'organization' };
  render(
    <EnterpriseSupply
      language="zh-CN"
      recipient="我的电脑"
      sources={[
        {
          connection: {
            id: source.id,
            accountId: 'account',
            deviceId: 'device',
            baseUrl: 'https://enterprise.example',
            state: 'connected',
            availability: 'available'
          },
          status: 'ready',
          catalog: {
            models: [
              {
                id: 'model',
                name: '通义千问',
                providerName: '阿里云',
                source
              }
            ],
            agents: []
          }
        }
      ]}
    />
  );
  const supply = screen.getByRole('region', { name: '资源供给' });
  expect(within(supply).getByText('阿里云')).toBeTruthy();
});
