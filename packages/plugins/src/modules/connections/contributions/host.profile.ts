import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 10,
  value: {
    worker: [
      'keeco-connections',
      'keeco-connections-egress',
      'keeco-connections-host-facts',
      'keeco-connections-tools'
    ],
    entries: [
      {
        slots: ['connections.runtime'],
        id: 'keeco-connections-egress',
        name: '@keeco/connections/egress'
      },
      {
        slots: ['connections.runtime'],
        id: 'keeco-connections-host-facts',
        name: '@keeco/connections/host-facts'
      },
      {
        slots: ['connections.runtime'],
        id: 'keeco-connections-tools',
        name: '@keeco/connections/tools'
      },
      {
        slots: ['connections.runtime'],
        id: 'keeco-connections-auth-device-code',
        name: '@keeco/connections/auth-device-code'
      },
      {
        slots: ['connections.runtime'],
        id: 'keeco-connections-auth-oauth-pkce',
        name: '@keeco/connections/auth-oauth-pkce'
      },
      {
        slots: ['connections.runtime'],
        id: 'keeco-connections-auth-secret-input',
        name: '@keeco/connections/auth-secret-input'
      },
      {
        slots: ['connections.runtime'],
        id: 'keeco-connections-auth-mcp',
        name: '@keeco/connections/auth-mcp'
      },
      {
        slots: ['local.auth'],
        id: 'keeco-connections-auth-cli',
        name: '@keeco/connections/auth-cli'
      },
      {
        slots: ['api.connections', 'local.connections'],
        id: 'keeco-connections',
        name: '@keeco/plugins/connections'
      },
      {
        slots: ['local.connections'],
        id: 'keeco-host-network',
        name: '@keeco/plugins/connections/host-network'
      },
      {
        slots: ['local.connections'],
        id: 'keeco-device-discovery',
        name: '@keeco/plugins/connections/device-discovery'
      }
    ]
  } satisfies HostProfile
};
