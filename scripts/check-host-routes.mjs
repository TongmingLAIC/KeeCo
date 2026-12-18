// One handler per route across the Web and personal-local hosts, and a recorded
// reason for every route module only one host mounts.
//
// Both hosts mount the same route modules over injected storage ports
// (CONTRIBUTING.md, "Application storage boundary"). A second file that
// registers a route another file already owns is a copied handler unless the
// route is listed in TWINS with the reason its two answers differ by design.
//
// A route module (the top-level declaration that registers the routes) that
// only one host reaches is listed in ONE_HOST as [host, reason, note?].
// PENDING marks a shared feature still missing from the other host; mounting
// it there removes the entry. Reachability follows references from each
// host's entry, so a module mounted through a registry reads as unmounted.
//
//   node scripts/check-host-routes.mjs            check
//   node scripts/check-host-routes.mjs --report   also list the one-host routes
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { collectApiRoutes, loadApiSources, reachableDeclarations } from './lib/api-routes.mjs';

const HOSTS = {
  web: { file: 'apps/api/src/app.ts', name: 'buildApp' },
  local: { file: 'apps/api/src/local-entry.ts', name: 'startPersonalLocal' }
};

const SHELL = 'each host builds its own HTTP shell';
const IDENTITY = 'a local owner and a managed account are different identity models';
const UNMOUNTED =
  'the local host answers 501 host_capability_unavailable when it does not mount it';

export const TWINS = {
  'GET /health/live': SHELL,
  'GET /health/ready': SHELL,
  'GET /api/public/v1/download-publisher': SHELL,
  'GET /*': 'the static client fallback and the development proxy are alternatives',
  'GET /api/public/v1/auth-mode': IDENTITY,
  'GET /api/v1/me': IDENTITY,
  'GET /api/center/v1/me': IDENTITY,
  'GET /api/v1/account/connection': IDENTITY,
  'GET /api/self/v1/agent-center/agents': UNMOUNTED,
  'GET /api/self/v1/asr-preference': UNMOUNTED,
  'GET /api/v1/session-commands': UNMOUNTED,
  'GET /api/v1/sessions/:sessionId/optimizations': UNMOUNTED,
  'GET /api/public/v1/branding': 'the local host serves the default profile without a store',
  'GET /api/self/v1/creator-reviews': 'the desktop forwards to the connected enterprise queue',
  'POST /api/self/v1/creator-reviews': 'the desktop forwards to the connected enterprise queue',
  'GET /api/v1/connections': 'connectors.ts yields the list to connections-v1.ts (omitListRoute)'
};

const TEAM =
  'a team deployment: managed accounts, organization governance, the model gateway or the cloud end of a device connection';
const PERSONAL =
  'the personal device: local processes, the LAN, the operating system or the desktop end of a device connection';
const LEGACY = 'reads records only an upgraded Web deployment holds';
const PENDING = 'a shared product feature the other host does not mount yet';
const DESKTOP_PLUGIN = 'its plugin manifest declares the capabilities for desktop hosts';

const src = (file, declaration) => `apps/api/src/${file}.ts#${declaration}`;

export const ONE_HOST = {
  [src('a2a-cards', 'registerPublicAgentCards')]: [
    'web',
    TEAM,
    'public cards for agents published by the inbound A2A service'
  ],
  [src('a2a-peers', 'registerA2APeersRoutes')]: [
    'web',
    TEAM,
    'deployment approvals for the outbound A2A peers server-side agents call'
  ],
  [src('account-contexts', 'registerAccountContextRoutes')]: ['web', IDENTITY],
  [src('account-quotas', 'registerAccountQuotaRoutes')]: ['web', TEAM],
  [src('agent-candidate-evidence', 'registerAgentCandidateEvidenceRoutes')]: ['web', TEAM],
  [src('agent-construction', 'registerAgentConstructionRoutes')]: ['web', TEAM],
  [src('agent-conversations', 'registerAgentConvRoutes')]: ['web', LEGACY],
  [src('agent-release-grants', 'registerAgentReleaseGrantRoutes')]: ['web', TEAM],
  [src('web/platform-routes', 'mountPlatformRoutes')]: ['web', SHELL],
  [src('web/realtime', 'mountRealtime')]: ['web', SHELL],
  [src('composition/web/security-surface', 'registerSecuritySurface')]: ['web', SHELL],
  [src('composition/web/system-surface', 'registerSystemStatusSurface')]: ['web', SHELL],
  [src('composition/web/system-surface', 'registerMonitorStream')]: ['web', SHELL],
  [src('auth', 'registerAuthRoutes')]: ['web', IDENTITY],
  [src('channel-host', 'registerChannelHostRoutes')]: ['web', TEAM],
  [src('channels', 'registerChannelRoutes')]: ['web', TEAM],
  [src('cloud-peer-sessions', 'registerCloudPeerSessions')]: ['web', TEAM],
  [src('connection-transport', 'registerConnectionTransportRoutes')]: ['web', TEAM],
  [src('conversion', 'registerConversionRoutes')]: ['web', PENDING],
  [src('device-resources', 'registerDeviceResources')]: ['web', TEAM],
  [src('document-host', 'registerDocumentHostRoutes')]: [
    'web',
    TEAM,
    'callbacks from the out-of-process document editors a deployment configures'
  ],
  [src('enterprise-access', 'registerEnterpriseAccess')]: ['web', TEAM],
  [src('enterprise-creator-reviews', 'registerEnterpriseCreatorReviews')]: ['web', TEAM],
  [src('feishu-oauth', 'registerFeishuOAuthRoutes')]: ['web', IDENTITY],
  [src('gateway-admin', 'registerGatewayAdminRoutes')]: ['web', TEAM],
  [src('gateway', 'registerGatewayRoutes')]: ['web', TEAM],
  [src('identity-authorization', 'registerIdentityAuthorizationRoutes')]: ['web', TEAM],
  [src('imports', 'registerImportRoutes')]: ['web', TEAM],
  [src('intent-router', 'registerIntentRouterRoutes')]: ['web', PENDING],
  [src('interaction-enterprise-devices', 'registerInteractionEnterpriseDeviceRoutes')]: [
    'web',
    TEAM
  ],
  [src('interaction-enterprise', 'registerInteractionEnterpriseAttachRoutes')]: ['web', TEAM],
  [src('interaction-node-admin', 'registerInteractionNodeAdminRoutes')]: ['web', TEAM],
  [src('interaction-node-broker', 'registerInteractionNodeBrokerRoute')]: ['web', TEAM],
  [src('interaction-node-ws', 'registerInteractionNodeRoute')]: ['web', TEAM],
  [src('interaction-ops', 'registerInteractionOpsRoutes')]: ['web', TEAM],
  [src('login-devices', 'registerLoginDevices')]: ['web', IDENTITY],
  [src('matter-history', 'registerMatterHistoryRoutes')]: ['web', PENDING],
  [src('native-agent-executions', 'registerAgentExecutionRoutes')]: [
    'web',
    TEAM,
    'the runtime API for service accounts'
  ],
  [src('oauth-auth', 'registerOAuthAuthRoutes')]: ['web', IDENTITY],
  [src('plugin-composition-publications', 'registerPluginCompositionPublicationRoutes')]: [
    'web',
    TEAM
  ],
  [src('plugin-harness-status', 'registerHarnessLifecycleStatusRoutes')]: ['web', PENDING],
  [src('plugin-online-configuration', 'registerPluginOnlineConfiguration')]: ['web', TEAM],
  [src('plugin-platform', 'registerPluginPlatformRoutes')]: ['web', TEAM],
  [src('plugin-runtime-lifecycle', 'registerPluginRuntimeLifecycleRoutes')]: [
    'web',
    TEAM,
    'administration of the deployment’s runtime plugins'
  ],
  [src('residual', 'registerResidualRoutes')]: [
    'web',
    'compatibility routes; each moves to its owning module or is retired'
  ],
  [src('runtime-identity', 'registerManagedAuthMode')]: ['web', IDENTITY],
  [src('runtime-plugin-governance', 'registerRuntimePluginGovernance')]: ['web', TEAM],
  [src('sandboxes', 'registerSandboxRoutes')]: ['web', TEAM],
  [src('self-gateway', 'registerSelfGatewayRoutes')]: ['web', TEAM],
  [src('service-accounts', 'registerServiceAccountRoutes')]: ['web', TEAM],
  [src('sync-transport', 'registerCloudExitPlanRoute')]: ['web', TEAM],
  [src('team-spaces', 'registerTeamSpaceRoutes')]: ['web', TEAM],
  [src('todo-account-device', 'registerAccountTodoDeviceRoute')]: ['web', TEAM],
  [src('traces', 'registerTraceRoutes')]: ['web', TEAM],
  [src('web-device-access', 'registerWebDeviceAccess')]: ['web', TEAM],
  [src('web-device-authorization', 'registerWebDeviceAuthorization')]: ['web', TEAM],
  [src('websearch', 'registerWebSearchRoutes')]: ['web', PENDING],

  [src('app-core', 'createLocalHttpApp')]: ['local', SHELL],
  [src('device-discovery', 'registerDeviceDiscoveryRoutes')]: ['local', PERSONAL],
  [src('external-agents', 'registerExternalAgentRoutes')]: ['local', PERSONAL],
  [src('external-projects', 'registerExternalProjectRoutes')]: ['local', PERSONAL],
  [src('feishu-connection', 'mountFeishuConnection')]: ['local', PENDING],
  [src('framework-skill-routes', 'registerFrameworkSkillRoutes')]: [
    'local',
    PERSONAL,
    'skills linked into the agent frameworks installed on this device'
  ],
  [src('keeco-creation', 'registerKeeCoCreationRoutes')]: ['local', PENDING],
  [src('knowledge-subscription-routes', 'registerKnowledgePlanRoutes')]: ['local', PENDING],
  [src('knowledge-subscription-routes', 'registerKnowledgeTtsModelsRoute')]: ['local', PENDING],
  [src('linkee-briefings', 'registerLinkeeBriefings')]: ['local', DESKTOP_PLUGIN],
  [src('local-account-connection', 'registerLocalAccountConnection')]: ['local', PERSONAL],
  [src('local-account-resources', 'registerLocalAccountResources')]: ['local', PERSONAL],
  [src('local-authoring', 'openLocalAuthoring')]: ['local', PENDING],
  [src('local-creator-reviews', 'registerLocalCreatorReviews')]: ['local', PERSONAL],
  [src('local-data-chat', 'mountLocalDataChat')]: ['local', DESKTOP_PLUGIN],
  [src('personal/account-routes', 'mountAccountRoutes')]: ['local', SHELL],
  [src('personal/host-services', 'composeHostServices')]: ['local', SHELL],
  [src('personal-contacts', 'registerPersonalContactRoutes')]: ['local', PERSONAL],
  [src('local-host-auth', 'registerLocalHostAuth')]: ['local', IDENTITY],
  [src('local-product-routes', 'registerLocalProductRoutes')]: ['local', SHELL],
  [src('local-resource-directory', 'registerLocalResourceVersions')]: ['local', PERSONAL],
  [src('peer-connections', 'registerPeerConnectionRoutes')]: ['local', PERSONAL],
  [src('plugin-feishu-calendar-sources', 'registerFeishuCalendarSources')]: ['local', PENDING],
  [src('plugin-mcp-sharing', 'registerPluginMcpSharing')]: ['local', PENDING],
  [src('plugin-system-calendar', 'registerInstalledSystemCalendarRoutes')]: ['local', PERSONAL],
  [src('protocol-agent-registry', 'registerProtocolAgentRoutes')]: [
    'local',
    PERSONAL,
    'the external agents the owner runs on this device'
  ],
  [src('tencent-meeting-connection', 'mountTencentMeetingConnection')]: ['local', PENDING],
  [src('user-terminals', 'registerUserTerminalRoutes')]: ['local', PERSONAL],
  [src('whiteboards', 'mountWhiteboards')]: ['local', DESKTOP_PLUGIN]
};

export async function runHostRouteCheck(rootDir, { twins = TWINS, oneHost = ONE_HOST } = {}) {
  const sources = await loadApiSources(rootDir);
  const { routes, unresolved } = await collectApiRoutes(rootDir, { sources });

  const owners = new Map();
  for (const route of routes) {
    const key = `${route.method} ${route.path}`;
    if (!owners.has(key)) owners.set(key, []);
    owners.get(key).push(route);
  }

  const failures = [];
  const copied = new Set();
  for (const [key, registrations] of owners) {
    const files = [...new Set(registrations.map((route) => route.file))];
    if (files.length < 2) continue;
    copied.add(key);
    if (twins[key]) continue;
    const at = registrations.map((route) => `${route.file}:${route.line}`).join(' and ');
    failures.push(
      `${key} is registered at ${at}; mount one route module on both hosts with the storage port injected, or record in TWINS why the answers differ`
    );
  }
  for (const key of Object.keys(twins))
    if (!copied.has(key))
      failures.push(`TWINS lists ${key}, which no longer has two handlers; remove the entry`);

  const reach = Object.fromEntries(
    Object.entries(HOSTS).map(([host, entry]) => [host, reachableDeclarations(sources, [entry])])
  );
  const modules = new Map();
  for (const route of routes) {
    const key = `${route.file}#${route.topLevelDeclaration}`;
    if (!modules.has(key)) {
      const web = reach.web.has(key);
      const local = reach.local.has(key);
      modules.set(key, {
        host: web && local ? 'both' : web ? 'web' : local ? 'local' : 'none',
        routes: []
      });
    }
    modules.get(key).routes.push(route);
  }

  const only = { web: [], local: [], none: [] };
  const byReason = new Map();
  let shared = 0;
  for (const [key, { host, routes: registered }] of modules) {
    const recorded = oneHost[key];
    if (host === 'both') {
      shared += registered.length;
      if (recorded)
        failures.push(`ONE_HOST lists ${key}, which both hosts now mount; remove the entry`);
      continue;
    }
    for (const route of registered)
      only[host].push(`${route.method} ${route.path}  ${route.file}:${route.line}`);
    const reached =
      host === 'none'
        ? 'neither host reaches'
        : `only the ${host === 'web' ? 'Web' : 'local'} host reaches`;
    if (!recorded)
      failures.push(
        `${key} registers ${registered.length} route(s) ${reached}; mount it on both hosts with its storage port injected, or record in ONE_HOST why it belongs to one`
      );
    else if (recorded[0] !== host)
      failures.push(
        `ONE_HOST records ${key} for ${recorded[0]}, but ${reached} it; correct the entry`
      );
    else byReason.set(recorded[1], (byReason.get(recorded[1]) ?? 0) + registered.length);
  }
  for (const key of Object.keys(oneHost))
    if (!modules.has(key))
      failures.push(`ONE_HOST lists ${key}, which registers no routes; remove the entry`);
  for (const list of Object.values(only)) list.sort();

  return {
    failures,
    unresolved,
    only,
    shared,
    byReason,
    stats: { routes: owners.size, twins: copied.size }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const report = process.argv.includes('--report');
  const result = await runHostRouteCheck(rootDir);
  for (const entry of result.unresolved)
    console.warn(
      `host routes: ${entry.file}:${entry.line}: route path ${entry.expression} is not statically resolvable and was not compared`
    );
  if (report) {
    console.log(
      `host routes: ${result.shared} routes are reachable from both hosts, ${result.only.web.length} from the Web host only, ${result.only.local.length} from the local host only, ${result.only.none.length} from neither`
    );
    for (const [reason, count] of [...result.byReason].sort((a, b) => b[1] - a[1]))
      console.log(`  ${String(count).padStart(4)}  ${reason}`);
    for (const host of ['web', 'local', 'none']) {
      console.log(`${host} only:`);
      for (const route of result.only[host]) console.log(`  ${route}`);
    }
  }
  if (result.failures.length > 0) {
    console.error('host routes:');
    for (const failure of result.failures) console.error(`  ${failure}`);
    process.exitCode = 1;
  } else
    console.log(
      `host routes: ok; ${result.stats.routes} routes, ${result.stats.twins} with a recorded second handler, ${result.only.web.length + result.only.local.length + result.only.none.length} on one host with a recorded reason`
    );
}
