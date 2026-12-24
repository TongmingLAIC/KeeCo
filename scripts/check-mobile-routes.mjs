// Stale-mapping guard for the mobile native transport.
//
// The phone has no HTTP backend: src/client/shared/api/mobileNativeTransport.ts
// answers a subset of the API by matching request paths and calling the native
// bridge. A route it does not match is answered as unavailable, so a backend
// route missing on mobile is expected. The failure this guards is the reverse:
// a matcher that survives after the backend route it mirrors was renamed or
// removed. A matcher that answers a path no backend has is listed in UNBACKED.
//
//   node scripts/check-mobile-routes.mjs            check the matchers
//   node scripts/check-mobile-routes.mjs --report   also list the local-host
//                                                   routes mobile does not map
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  collectApiRoutes,
  loadApiSources,
  pathReaches,
  reachableDeclarations,
  routeSegments
} from './lib/api-routes.mjs';
import { collectMobileRoutes } from './lib/mobile-routes.mjs';

const LOCAL_HOST_ENTRY = { file: 'apps/api/src/local-entry.ts', name: 'startPersonalLocal' };

const NATIVE_REMINDERS = 'the phone schedules native reminders; no HTTP host has them';

/** Matchers that answer a path no backend route has, with the reason. */
export const UNBACKED = {
  'POST /api/self/v1/maas/providers/import-gateway-key':
    'only the trusted phone host redeems the gateway ticket and seals the key locally',
  'POST /api/v1/personal-todos/reminders/open': NATIVE_REMINDERS,
  'POST /api/v1/personal-todos/reminders/request': NATIVE_REMINDERS
};

function describe(matcher) {
  return matcher.kind === 'prefix' ? `${matcher.prefix}*` : `/${matcher.segments.join('/')}`;
}

function covers(matcher, route) {
  return matcher.kind === 'prefix'
    ? route.path.startsWith(matcher.prefix)
    : pathReaches(matcher.segments, route.path);
}

function accepts(method, route) {
  return method === null || route.method === method || route.method === '*';
}

export async function runMobileRouteCheck(rootDir, { report = false, unbacked = UNBACKED } = {}) {
  const sources = await loadApiSources(rootDir);
  const backend = await collectApiRoutes(rootDir, { sources });
  const mobile = collectMobileRoutes(rootDir);

  // The static client fallback, the development proxy and the plugin route
  // dispatcher answer every path, so they are not evidence that an API route exists.
  const routes = backend.routes.filter(
    (route) => !['*', 'api/v1/*'].includes(routeSegments(route.path).join('/'))
  );

  const failures = new Set();
  const excused = new Set();
  for (const matcher of mobile.unrecognized)
    failures.add(
      `${matcher.file}:${matcher.line}: route matcher ${matcher.text} is not in a form scripts/lib/mobile-routes.mjs can read; write it as a 'METHOD /path' or '/path' comparison, a startsWith prefix, an anchored regular expression, or a segments chain bounded by segments.length`
    );
  for (const matcher of mobile.served) {
    const sameShape = routes.filter((route) => covers(matcher, route));
    for (const method of matcher.methods ?? [null]) {
      if (sameShape.some((route) => accepts(method, route))) continue;
      const key = `${method ?? 'ANY'} ${describe(matcher)}`;
      if (unbacked[key]) {
        excused.add(key);
        continue;
      }
      const registered = [...new Set(sameShape.map((route) => route.method))].sort();
      failures.add(
        `${matcher.file}:${matcher.line}: the mobile transport answers ${method ?? 'ANY'} ${describe(matcher)}, but ${
          registered.length > 0
            ? `the backend registers that path only for ${registered.join(', ')}`
            : 'no backend route has that path'
        }; update the matcher to the current route, remove it, or record in UNBACKED why no backend route exists`
      );
    }
  }
  for (const key of Object.keys(unbacked))
    if (!excused.has(key))
      failures.add(
        `UNBACKED lists ${key}, which now has a backend route or no longer has a matcher; remove the entry`
      );

  const unmapped = [];
  if (report) {
    const reached = reachableDeclarations(sources, [LOCAL_HOST_ENTRY]);
    const seen = new Set();
    for (const route of backend.routes) {
      const key = `${route.method} ${route.path}`;
      if (seen.has(key) || !reached.has(`${route.file}#${route.topLevelDeclaration}`)) continue;
      seen.add(key);
      const mapped = mobile.served.some(
        (matcher) =>
          covers(matcher, route) &&
          (matcher.methods ?? [null]).some(
            (method) => method === null || route.method === '*' || route.method === method
          )
      );
      if (!mapped) unmapped.push({ key, file: route.file, line: route.line });
    }
    unmapped.sort((a, b) => a.key.localeCompare(b.key));
  }

  return {
    failures: [...failures],
    unresolved: backend.unresolved,
    unmapped,
    stats: {
      backendRoutes: backend.routes.length,
      matchers: mobile.served.length,
      files: mobile.files.length
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const report = process.argv.includes('--report');
  const result = await runMobileRouteCheck(rootDir, { report });
  for (const entry of result.unresolved)
    console.warn(
      `mobile routes: ${entry.file}:${entry.line}: backend route path ${entry.expression} is not statically resolvable and was not compared`
    );
  if (report) {
    console.log(
      `mobile routes: ${result.unmapped.length} local-host routes have no mobile matcher and are answered as unavailable on the phone (a prefix matcher counts for its whole family):`
    );
    for (const route of result.unmapped) console.log(`  ${route.key}  ${route.file}:${route.line}`);
  }
  if (result.failures.length > 0) {
    console.error('mobile routes: stale or unreadable matchers:');
    for (const failure of result.failures) console.error(`  ${failure}`);
    process.exitCode = 1;
  } else
    console.log(
      `mobile routes: ok; ${result.stats.matchers} matchers in ${result.stats.files} files each reach one of ${result.stats.backendRoutes} backend route registrations or are listed in UNBACKED`
    );
}
