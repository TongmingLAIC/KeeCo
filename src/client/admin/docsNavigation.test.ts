import { describe, expect, it } from 'vitest';
import { buildCenterNavigation } from '@keeco/plugins/platform-console/client/navigation';
import { buildTenantNavigation } from '@keeco/plugins/tenant-console/client/navigation';
import { buildAdminDocsHref } from '@keeco/plugins/console-ui/client/docsNavigation';

describe('admin documentation navigation', () => {
  it('maps every center navigation item to its platform document', () => {
    const hrefs = Object.fromEntries(
      buildCenterNavigation().map((item) => [item.key, buildAdminDocsHref(item)])
    );

    expect(hrefs).toEqual({
      overview: '/docs/platform/workbench/overview',
      instances: '/docs/platform/operations/instances',
      sandboxes: '/docs/platform/operations/sandboxes',
      usage: '/docs/platform/governance/usage',
      tenants: '/docs/platform/workbench/workspaces',
      audit: '/docs/platform/security/audit',
      'model-specs': '/docs/platform/ai-resources/model-specs',
      branding: '/docs/platform/settings/branding',
      'login-hosts': '/docs/platform/settings/login-hosts'
    });
  });

  it('maps every workspace navigation item to its admin document', () => {
    const hrefs = Object.fromEntries(
      buildTenantNavigation('workspace-1').map((item) => [item.key, buildAdminDocsHref(item)])
    );

    const logicalHrefs = {
      overview: '/docs/admin/workbench/overview',
      endpoints: '/docs/admin/ai-resources/endpoints',
      models: '/docs/admin/ai-resources/models',
      tags: '/docs/admin/infrastructure/tags',
      'agent-center': '/docs/admin/agent-apps/agent-center',
      workflows: '/docs/admin/agent-apps/workflows',
      'agent-runtime-observability': '/docs/admin/agent-apps/agent-runtime-observability',
      'session-monitor': '/docs/admin/agent-apps/agent-runtime-observability',
      plugins: '/docs/admin/agent-apps/plugins',
      skills: '/docs/admin/agent-apps/skills',
      users: '/docs/admin/organization/users',
      'login-events': '/docs/admin/organization/login-events',
      teams: '/docs/admin/organization/teams',
      'enterprise-integration': '/docs/admin/organization/enterprise-auth',
      traces: '/docs/admin/ai-resources/traces',
      'model-services': '/docs/admin/ai-resources/model-services',
      'service-accounts': '/docs/admin/ai-resources/service-accounts',
      'speech-recognition': '/docs/admin/ai-resources/speech-recognition',
      'gateway-security': '/docs/admin/ai-resources/gateway-security',
      usage: '/docs/admin/governance/usage',
      'exchange-rates': '/docs/admin/governance/exchange-rates',
      audit: '/docs/admin/security/audit',
      'interaction-ops': '/docs/admin/operations/interaction-ops',
      quotas: '/docs/admin/governance/quotas',
      'capability-policies': '/docs/admin/security/capability-policies',
      'computer-use-guide': '/docs/admin/operations/computer-use-guide',
      'interaction-devices': '/docs/admin/organization/interaction-devices',
      'interaction-endpoints': '/docs/admin/organization/interaction-endpoints',
      'node-pairing': '/docs/admin/organization/node-pairing'
    };
    expect(hrefs).toEqual(
      Object.fromEntries(
        Object.entries(logicalHrefs).map(([key, href]) => [key, `${href}?tid=workspace-1`])
      )
    );
  });
});
