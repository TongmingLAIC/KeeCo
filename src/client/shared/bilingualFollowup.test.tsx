import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { describeApproval } from '../app/genui/approvalPresentation';
import RunTree from '../app/session/RunTree';
import { presentCall } from '../app/session/callPresentation';
import type { SessionItemView } from '../app/session/types';
import { ApiError } from './api/errors';
import { changeInterfaceLanguage, setupI18n } from './i18n';
import { interfaceLocale } from './interfaceLocale';
import { PluginDocumentation } from '../app/plugins/catalog/PluginDocumentation';
const i18n = setupI18n();
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await i18n.changeLanguage('zh-CN');
});
const item = (payload: unknown): SessionItemView => ({
  itemId: 'call:1',
  sessionId: 's1',
  kind: 'call',
  parentItemId: null,
  revision: 1,
  throughCursor: 'c1',
  audience: 'members',
  payload
});
it('switches a pinned bilingual skill receipt without losing its name or stringifying metadata', async () => {
  await i18n.changeLanguage('zh-CN');
  const payload = {
    tool: 'skill.read',
    status: 'succeeded',
    activity: {
      version: 1,
      action: 'skillRead',
      identity: 'skill.read',
      source: 'skill',
      name: '证据核查',
      description: '读取资料',
      i18n: {
        defaultLocale: 'zh-CN',
        translations: {
          'zh-CN': { name: '证据核查', description: '读取资料' },
          en: { name: 'Evidence review', description: 'Read materials' }
        }
      }
    }
  };
  const original = JSON.stringify(payload);
  render(<RunTree item={item(payload)} />);
  expect(screen.getByLabelText('本轮技能').textContent).toContain('证据核查');
  await act(async () => {
    await i18n.changeLanguage('en-US');
  });
  const row = screen.getByLabelText('Skills for this turn');
  expect(row.textContent).toContain('Evidence review');
  expect(row.textContent).toContain('Read materials');
  expect(row.textContent).not.toContain('[object Object]');
  expect(JSON.stringify(payload)).toBe(original);
});
it.each(['workspace.files.write', 'project.files.write'])(
  'localizes a %s approval without changing its digest, target, raw input or authority',
  async (tool) => {
    await i18n.changeLanguage('en-US');
    const payload = {
      tool,
      runId: 'run',
      callId: 'call:1',
      status: 'intended',
      approval: { status: 'pending', requestDigest: 'a'.repeat(64), mode: 'always_ask' },
      receipt: { parameters: { path: '原始文件.md', content: '保持原文' } }
    };
    const original = JSON.stringify(payload);
    const request = describeApproval(item(payload), [item(payload)]);
    expect(request?.action).toBe('Write workspace file');
    expect(request?.requestDigest).toBe('a'.repeat(64));
    expect(request?.target).toBe('原始文件.md');
    expect(request?.changes.join(' ')).toContain('保持原文');
    expect(JSON.stringify(payload)).toBe(original);
    expect(presentCall(payload, 'en-US').statusLabel).toBe('Awaiting response');
  }
);
it('translates known errors at display time while preserving raw evidence and unknown errors', async () => {
  const body = { code: 'terminal_control_lost', message: '原始服务端错误' };
  const error = new ApiError(409, body.message, body);
  await i18n.changeLanguage('en-US');
  expect(error.message).toContain('Take control again');
  expect(error.originalMessage).toBe(body.message);
  expect(error.body).toBe(body);
  await i18n.changeLanguage('zh-CN');
  expect(error.message).toContain('重新接管');
  expect(new ApiError(409, '原始第三方证据', { code: 'third_party_unknown' }).message).toBe(
    '原始第三方证据'
  );
});
it('keeps language unchanged when trusted-host persistence fails', async () => {
  await i18n.changeLanguage('zh-CN');
  const bridge = {
    setLanguage: vi.fn(async () => {
      throw Error('disk_full');
    })
  };
  vi.stubGlobal('keecoHost', bridge);
  await expect(changeInterfaceLanguage('en-US')).rejects.toThrow('disk_full');
  expect(i18n.language).toBe('zh-CN');
});
it('selects declared document bodies and preserves logical selection on language changes', async () => {
  await i18n.changeLanguage('zh-CN');
  const files = [
    {
      path: 'README.md',
      documentPath: 'README.md',
      language: 'zh' as const,
      title: '插件说明',
      content: '# 中文说明',
      digest: 'sha256:a',
      i18n: {
        defaultLocale: 'zh-CN',
        translations: { 'zh-CN': { title: '插件说明' }, en: { title: 'Overview' } }
      }
    },
    {
      path: 'en/README.md',
      documentPath: 'README.md',
      language: 'en' as const,
      title: '插件说明',
      content: '# English overview',
      digest: 'sha256:b',
      i18n: {
        defaultLocale: 'zh-CN',
        translations: { 'zh-CN': { title: '插件说明' }, en: { title: 'Overview' } }
      }
    }
  ];
  render(<PluginDocumentation files={files} />);
  expect(screen.getByRole('heading', { name: '中文说明' })).toBeTruthy();
  await act(async () => {
    await i18n.changeLanguage('en-US');
  });
  expect(await screen.findByRole('heading', { name: 'English overview' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '中文说明' })).toBeNull();
  expect(files[0]?.content).toBe('# 中文说明');
});
it('uses the application locale for dates and numbers without changing the time zone or value', async () => {
  const timestamp = new Date('2026-10-24T03:00:00Z');
  await i18n.changeLanguage('en-US');
  expect(
    timestamp.toLocaleDateString(interfaceLocale(), { timeZone: 'Asia/Shanghai', month: 'long' })
  ).toBe('October');
  await i18n.changeLanguage('zh-CN');
  expect(
    timestamp.toLocaleDateString(interfaceLocale(), { timeZone: 'Asia/Shanghai', month: 'long' })
  ).toBe('十月');
  expect(timestamp.toISOString()).toBe('2026-10-24T03:00:00.000Z');
});
it('keeps user-defined asset names verbatim when English metadata is absent', async () => {
  await i18n.changeLanguage('en-US');
  const payload = {
    tool: 'skill.read',
    status: 'succeeded',
    activity: {
      version: 1,
      action: 'skillRead',
      identity: 'skill.read',
      source: 'skill',
      name: '保存',
      description: '这是用户自己的名称',
      i18n: {
        defaultLocale: 'zh-CN',
        translations: { 'zh-CN': { name: '保存', description: '这是用户自己的名称' } }
      }
    }
  };
  render(<RunTree item={item(payload)} />);
  expect(screen.getByLabelText('Skills for this turn').textContent).toContain('保存');
});
it('keeps Office edits readable in English without losing the exact approved content', async () => {
  await i18n.changeLanguage('en-US');
  const payload = {
    tool: 'office.use',
    status: 'intended',
    runId: 'run',
    callId: 'edit',
    approval: { status: 'pending', requestDigest: 'b'.repeat(64), mode: 'on_demand' },
    receipt: {
      parameters: {
        operation: 'transact',
        arguments: {
          documentId: 'doc',
          commands: [{ type: 'replaceAllText', find: '旧标题', replacement: '新标题' }]
        }
      }
    }
  };
  const original = JSON.stringify(payload);
  const approval = describeApproval(item(payload), []);
  expect(approval?.changes.join(' ')).toContain('Replace text');
  expect(approval?.changes.join(' ')).toContain('旧标题');
  expect(approval?.changes.join(' ')).toContain('新标题');
  expect(approval?.requestDigest).toBe('b'.repeat(64));
  const view = presentCall(payload, 'en-US');
  expect(JSON.stringify(view.inputPresentation)).toContain('Replace text');
  expect(JSON.stringify(view.inputPresentation)).not.toContain('修改内容');
  expect(JSON.stringify(payload)).toBe(original);
});
