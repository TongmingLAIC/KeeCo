import { expect, it } from 'vitest';
import en from '../../shared/locales/interface-en-US.json';
import zh from '../../shared/locales/interface-zh-CN.json';
import { agentPermissionOptions } from '@keeco/plugins/permission-control/client/options';
import { agentPermissionLabels } from '@keeco/plugins/permission-control/client/options';
import { approvalModeLabels } from '../../app/genui/approvalPresentation';

it('uses the same confirmation and review names across permission surfaces', () => {
  for (const [mode, label] of [
    ['on_demand', '变更前确认'],
    ['on_risk', '自动审查']
  ] as const) {
    expect(agentPermissionOptions.find((entry) => entry.value === mode)?.label).toBe(label);
    expect(agentPermissionLabels[mode]).toBe(label);
    expect(approvalModeLabels?.[mode]).toBe(label);
  }
  for (const entry of agentPermissionOptions) {
    expect(zh[entry.label as keyof typeof zh], entry.label).toBeTruthy();
    expect(en[entry.label as keyof typeof en], entry.label).toBeTruthy();
    expect(zh[entry.hint as keyof typeof zh], entry.hint).toBeTruthy();
    expect(en[entry.hint as keyof typeof en], entry.hint).toBeTruthy();
  }
  expect(en['变更前确认']).toBe('Confirm before changes');
  expect(en['自动审查']).toBe('Auto-review');
});
