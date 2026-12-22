import { Database } from 'lucide-react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { PluginFeatureOverview } from './DeclaredPluginCapabilities';

afterEach(cleanup);

const pkg = {
  packageKey: '@example/docs',
  packageId: '01900000-0000-7000-8000-000000000063',
  originalVersion: '1.0.0',
  digest: 'docs',
  components: [],
  publicActions: Array.from({ length: 8 }, (_, index) => ({
    id: 'docs.read' + index,
    title: '读取资料 ' + index,
    description: '查看选中的资料 ' + index
  }))
};

it('previews the first three available groups and shows only their public operations on demand', async () => {
  const capabilityGroups = Array.from({ length: 5 }, (_, index) => ({
    id: 'group' + index,
    title: '章节 ' + index,
    summary: '查看本章资料',
    capabilities: index ? ['docs.read' + index] : ['internal.operation']
  }));
  render(<PluginFeatureOverview pkg={{ ...pkg, capabilityGroups }} />);
  expect(screen.getAllByRole('listitem')).toHaveLength(3);
  expect(screen.queryByText('章节 0')).toBeNull();
  expect(screen.queryByText('章节 4')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /章节 1/ }));
  const dialog = within(await screen.findByRole('dialog', { name: '章节 1' }));
  expect(dialog.getByText('读取资料 1')).toBeTruthy();
  expect(dialog.queryByText('读取资料 2')).toBeNull();
});

it('previews ungrouped actions and keeps the full index searchable', async () => {
  render(<PluginFeatureOverview pkg={pkg} />);
  expect(screen.getByText('读取资料 0')).toBeTruthy();
  expect(screen.queryByText('读取资料 7')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '全部功能' }));
  const dialog = within(await screen.findByRole('dialog', { name: '全部功能' }));
  fireEvent.change(dialog.getByRole('textbox', { name: '搜索功能' }), {
    target: { value: '读取资料 7' }
  });
  expect(dialog.getByText('读取资料 7')).toBeTruthy();
  expect(dialog.queryByText('读取资料 0')).toBeNull();
});

const workflow = {
  ...pkg,
  generatedBy: 'Klein',
  features: [
    {
      key: 'run_workflow',
      name: { 'zh-CN': '提交工单', en: 'Submit a ticket' },
      summary: {
        'zh-CN': '在已授权的网站填写工单。',
        en: 'Fill out a ticket on an authorized site.'
      }
    }
  ],
  publicActions: [
    {
      id: 'run_workflow',
      title: '提交工单',
      description:
        '在已授权的网站填写工单。开始时传 action=start 和 input，用户交还原标签后传 action=resume。'
    }
  ]
};

it('uses the generated workflow summary in both its preview and the full operation list', async () => {
  render(<PluginFeatureOverview pkg={workflow} />);
  expect(screen.getByText('在已授权的网站填写工单。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '全部功能' }));
  const dialog = within(await screen.findByRole('dialog', { name: '全部功能' }));
  expect(dialog.getByText('在已授权的网站填写工单。')).toBeTruthy();
  expect(screen.queryByText(/action=start/)).toBeNull();
});

it('keeps a declared action when the generated summary is missing or the producer differs', () => {
  const { rerender } = render(<PluginFeatureOverview pkg={{ ...workflow, features: [] }} />);
  expect(screen.getByText(/action=start/)).toBeTruthy();
  rerender(<PluginFeatureOverview pkg={{ ...workflow, generatedBy: 'another-producer' }} />);
  expect(screen.getByText(/action=start/)).toBeTruthy();
});

it('keeps highlights restricted to published operations and preserves the full operation count', async () => {
  render(
    <PluginFeatureOverview
      pkg={pkg}
      highlights={[
        {
          key: 'read',
          title: '查阅资料',
          summary: '按标题查看',
          icon: Database,
          operations: ['docs.read4', 'internal']
        },
        {
          key: 'missing',
          title: '未开放的能力',
          summary: '未开放',
          icon: Database,
          operations: ['internal']
        }
      ]}
    />
  );
  expect(screen.queryByText('未开放的能力')).toBeNull();
  expect(screen.getByText('8 项操作')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /查阅资料/ }));
  const dialog = within(await screen.findByRole('dialog', { name: '查阅资料' }));
  expect(dialog.getByText('读取资料 4')).toBeTruthy();
  expect(dialog.queryByText('读取资料 0')).toBeNull();
});
