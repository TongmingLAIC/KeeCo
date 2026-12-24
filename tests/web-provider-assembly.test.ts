import { expect, it } from 'vitest';
import { assembleSkillProviders } from '../apps/api/src/skill-providers.js';
import { requiresWebSession } from '../apps/api/src/composition/web/request-policy.js';
import {
  webAccountFor,
  webDirectoryFor
} from '../apps/api/src/composition/web/connector-catalog.js';
import providers, {
  type WebNativeContribution
} from '@keeco/plugins/composition/bindings/web.native';

it('limits independent login requests to the provider’s registered route and method', () => {
  const auth = '/api/center/v1/auth/';
  expect(requiresWebSession('POST', auth + 'feishu/complete')).toBe(false);
  expect(requiresWebSession('GET', auth + 'feishu/complete')).toBe(true);
  expect(requiresWebSession('HEAD', auth + 'wecom/config')).toBe(false);
  expect(requiresWebSession('POST', auth + 'wecom/complete')).toBe(true);
  expect(requiresWebSession('GET', auth + 'unregistered/authorize')).toBe(true);
  expect(requiresWebSession('POST', auth + 'feishu/../other/callback')).toBe(true);
});

it('resolves the calendar installation without granting an extra directory route', () => {
  expect(webAccountFor('feishu-calendar')).toBe(webAccountFor('feishu'));
  expect(webDirectoryFor('feishu')?.packageKey).toBe('@keeco/plugins/feishu');
  expect(webDirectoryFor('feishu-calendar')).toBeUndefined();
  expect(webAccountFor('unknown')).toBeUndefined();
});

it('prepares only enabled installation skills and resolves their current services on each call', async () => {
  const calls: string[] = [];
  const skills = (key: string) => ({
    ensure: async (tenantId: string) => {
      calls.push(tenantId + '/' + key);
    }
  });
  let meeting = skills('meeting');
  const ctx = {
    codingSkills: skills('coding'),
    automationSkills: skills('automation'),
    get: (key: string) => (key === 'meetingSkills' ? meeting : skills('office'))
  };
  const prepare = await assembleSkillProviders(
    {
      composition: { mount: async () => ({ ctx }) },
      context: ctx
    } as unknown as Parameters<typeof assembleSkillProviders>[0],
    {} as Parameters<typeof assembleSkillProviders>[1]
  );
  await prepare('tenant-a', new Set(['@keeco/plugins/meeting']));
  meeting = skills('replaced');
  await prepare('tenant-b', new Set(['@keeco/plugins/meeting', '@keeco/plugins/documents']));
  expect(calls).toEqual([
    'tenant-a/coding',
    'tenant-a/automation',
    'tenant-a/meeting',
    'tenant-b/coding',
    'tenant-b/automation',
    'tenant-b/replaced',
    'tenant-b/office'
  ]);
});

it('keeps unavailable browser tools model-facing without the trusted invocation field', () => {
  const entries: readonly Pick<WebNativeContribution, 'packageKey' | 'unavailable'>[] = providers;
  const action = entries
    .flatMap((entry) => entry.unavailable?.specs() ?? [])
    .find((spec) => spec.id === 'browser.act');
  expect(action?.sideEffect).toBe('external-unknown');
  expect(action?.schema.properties).not.toHaveProperty('invocationId');
  expect(action?.schema.required).not.toContain('invocationId');
});
