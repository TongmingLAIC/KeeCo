import { pluginAccountOperation, pluginPublicActions } from '@keeco/contracts';
import { feishuProviderDefinition } from '@keeco/plugins/feishu';
import { shippedDeclaration } from '@keeco/plugins/composition';
import { describe, expect, it } from 'vitest';
import { feishuAccountPermissionGroups } from '../packages/plugins/src/modules/feishu/src/client/account-permissions.js';

const pkg = {
  publicActions: [
    { id: 'feishu-minutes.read-transcript', title: '读取飞书妙记转写', description: '读取转写' },
    { id: 'feishu-minutes.search', title: '搜索飞书妙记', description: '搜索妙记' },
    { id: 'feishu-minutes.detail', title: '读取飞书妙记基础信息', description: '读取基础信息' },
    { id: 'feishu-minutes.artifacts', title: '读取飞书妙记产物', description: '读取产物' }
  ],
  capabilityGroups: [
    {
      id: 'minutes',
      capabilities: [
        'feishu-minutes.read-transcript',
        'feishu-minutes.search',
        'feishu-minutes.detail',
        'feishu-minutes.artifacts'
      ]
    }
  ],
  declaredCapabilities: [
    {
      id: 'feishu-minutes.read-transcript',
      permissions: [
        {
          connection: 'feishu',
          identities: ['user'],
          scopeAlternatives: [['minutes:minutes.transcript:export']]
        }
      ]
    },
    {
      id: 'feishu-minutes.search',
      permissions: [
        {
          connection: 'feishu',
          identities: ['user'],
          scopeAlternatives: [['minutes:minutes.search:read']]
        }
      ]
    },
    {
      id: 'feishu-minutes.detail',
      permissions: [
        {
          connection: 'feishu',
          identities: ['user'],
          scopeAlternatives: [['minutes:minutes.basic:read']]
        }
      ]
    },
    {
      id: 'feishu-minutes.artifacts',
      permissions: [
        {
          connection: 'feishu',
          identities: ['user'],
          scopeAlternatives: [['minutes:minutes.artifacts:read']]
        }
      ]
    }
  ]
} as unknown as Parameters<typeof feishuAccountPermissionGroups>[0];

describe('Feishu account permission groups', () => {
  it('builds the Minutes group from the public actions and requests every new scope', () => {
    const groups = feishuAccountPermissionGroups(pkg, 'zh-CN');
    const minutes = groups.find((group) => group.id === 'minutes');
    expect(minutes?.title).toBe('妙记访问权限');
    expect(minutes?.entries.map((entry) => entry.id)).toEqual([
      'feishu-minutes.read-transcript',
      'feishu-minutes.search',
      'feishu-minutes.detail',
      'feishu-minutes.artifacts'
    ]);
    expect(minutes?.entries.flatMap((entry) => entry.scopes)).toEqual([
      ['minutes:minutes.transcript:export'],
      ['minutes:minutes.search:read'],
      ['minutes:minutes.basic:read'],
      ['minutes:minutes.artifacts:read']
    ]);
  });
});

it('matches each published permission group at dispatch, including identically named searches', () => {
  const d = shippedDeclaration('feishu');
  if (d?.specVersion !== '1.1') throw Error('Expected the published Feishu declaration');
  const actions = pluginPublicActions(d.capabilities, d.publicActions);
  const groups = feishuAccountPermissionGroups(
    {
      publicActions: actions,
      declaredCapabilities: d.capabilities,
      capabilityGroups: d.capabilityGroups
    },
    'zh-CN'
  );
  const permissionModule = feishuProviderDefinition().hooks.permissionModule!;
  const covered = new Set<string>();
  for (const group of groups) {
    for (const entry of group.entries) {
      const action = actions.find((item) => item.id === entry.id)!;
      const ids = [action.id, ...(action.implementations ?? [])];
      expect(entry.scopes.length).toBeGreaterThan(0);
      for (const cap of d.capabilities) {
        if (!ids.includes(cap.id)) continue;
        const account = pluginAccountOperation(cap);
        if (!account) throw Error('Missing account operation for ' + cap.id);
        expect(permissionModule(account.operationId, account.connectorId), cap.id).toBe(group.id);
        covered.add(cap.id);
      }
    }
  }
  expect(covered).toContain('feishu-minutes.search');
  expect(covered).toContain('feishu-task.search');
  expect(covered).toContain('feishu-mcp.add-comments');
});

it('uses the personal MCP descriptions in both languages and excludes legacy calendar credentials', () => {
  const declaration = shippedDeclaration('feishu');
  if (declaration?.specVersion !== '1.1') throw Error('Expected the published Feishu declaration');
  const published = {
    publicActions: pluginPublicActions(declaration.capabilities, declaration.publicActions),
    declaredCapabilities: declaration.capabilities,
    capabilityGroups: declaration.capabilityGroups
  };
  for (const language of ['zh-CN', 'en-US']) {
    const groups = feishuAccountPermissionGroups(published, language);
    const entries = groups
      .filter((group) => group.id.startsWith('mcp-'))
      .flatMap((group) => group.entries);
    expect(entries.find((entry) => entry.id === 'feishu-mcp.search-user')?.title).toBe(
      language === 'zh-CN' ? '搜索同事' : 'Search for colleagues'
    );
    expect(entries.map((entry) => entry.description).join(' ')).not.toMatch(
      /inputSchema|arguments/i
    );
  }
  expect(
    feishuAccountPermissionGroups(published, 'zh-CN', true).some((group) =>
      group.id.startsWith('mcp-')
    )
  ).toBe(false);
});
