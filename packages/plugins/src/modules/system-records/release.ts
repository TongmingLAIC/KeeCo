import { systemRecordActions, type SystemRecordDomain } from '@keeco/contracts';
import type { HostRoute } from '@keeco/contracts/host-route';
import { definePlugin, type Call, type SystemRecords } from '@keeco/kernel-api';
import type { ShippedPlugin } from '@keeco/plugin-platform/kernel';
import type { SystemRecordsPlugin } from './identity.js';
import { performSystemRecord, systemRecordHandlers, systemRecordTools } from './tools.js';

type RecordRoute = Omit<HostRoute<Call>, 'handler'> & {
  handle(records: SystemRecords, call: Call, body: unknown): Promise<unknown>;
};

/** The person sees what the system allows on the plugin's page, and can grant it there. */
const accessRoutes = (domain: SystemRecordDomain, permission: string): readonly RecordRoute[] =>
  (['GET', 'POST'] as const).map((method) => ({
    method,
    path: `/api/v1/system-records/${domain}/access`,
    operation: `system-records.${domain}.${method === 'GET' ? 'access' : 'ask'}`,
    capability: permission,
    ...(method === 'POST' ? { sameOrigin: true as const } : {}),
    handle: async (records, call) => ({
      access: await records.access(call, domain, { ask: method === 'POST' })
    })
  }));

/** Another page hands over a to-do that the person has just confirmed there. */
const createReminder: RecordRoute = {
  method: 'POST',
  path: '/api/v1/system-records/reminders',
  operation: 'system-records.reminders.create',
  capability: 'os.reminders.create',
  sameOrigin: true,
  body: systemRecordActions['reminders.create'],
  handle: async (records, call, body) => ({
    reminder: await performSystemRecord(
      records,
      'reminders',
      call,
      'reminders.create',
      systemRecordActions['reminders.create'].parse(body)
    )
  })
};

/**
 * A plugin over one kind of record that the operating system keeps. The system's own application
 * stays the only store: the plugin reads and writes there and keeps no copy.
 */
export function systemRecordsRelease({
  packageKey,
  domain,
  entry,
  provider,
  read,
  projection
}: SystemRecordsPlugin): ShippedPlugin {
  const routes = [
    ...accessRoutes(domain, read),
    ...(domain === 'reminders' ? [createReminder] : [])
  ];
  return {
    packageKey,
    tools: systemRecordTools(domain, provider),
    routes: routes.map(({ handle: _, ...route }) => route),
    module: {
      projection,
      plugin: definePlugin({
        name: entry,
        inject: ['systemRecords', 'tools', 'routes'],
        apply({ systemRecords, tools, routes: router }) {
          for (const { id, handler } of systemRecordHandlers(domain, systemRecords))
            tools.bind(id, handler);
          router.mount(
            routes.map(({ handle, ...route }) => ({
              ...route,
              handler: (call: Call, { body }: { body: unknown }) =>
                handle(systemRecords, call, body)
            }))
          );
        }
      })
    }
  };
}
