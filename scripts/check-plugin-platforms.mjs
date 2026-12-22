// Shipped plugin platform guard, runnable with plain node.
//
// A shipped plugin's keeco.yaml declares the systems it runs on in the root
// resource's spec.platforms. Only plugins outside system/ may omit the field
// and default to desktop and Web. Other declarations must agree with it:
//   runtime-family  plugin.package.json keeco.runtime.bundle.platforms
//   mobile-entry    a "./<name>/mobile" package export
//   host-roster     each host lists exactly the generated roster for its systems
import { glob, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LineCounter, parseAllDocuments } from 'yaml';

const MODULES = 'packages/plugins/src/modules';
const FAMILY = {
  windows: 'desktop',
  macos: 'desktop',
  linux: 'desktop',
  ios: 'mobile',
  android: 'mobile',
  web: 'web'
};
const SYSTEMS = Object.keys(FAMILY).filter((system) => system !== 'web');
const GROUP_KIND = {
  plugins: 'Plugin',
  agents: 'Agent',
  workflows: 'Workflow',
  skills: 'Skill',
  mcps: 'Mcp'
};

/**
 * The systems each host runs on. build-plugin-bundles.mjs writes each host's
 * roster from these, and the host file has to take its plugins from it.
 */
export const HOSTS = [
  {
    key: 'mobile',
    file: 'apps/mobile/host/trusted-plugin-registry.ts',
    systems: ['ios', 'android']
  },
  {
    key: 'web',
    file: 'apps/api/src/web/plugin-platform.ts',
    systems: ['web']
  },
  {
    key: 'desktop',
    file: 'apps/api/src/personal/applications.ts',
    systems: ['windows', 'macos', 'linux'],
    // Agent packages reach the desktop host through the external agent catalog,
    // which filters on spec.platforms itself.
    skips: (plugin) => plugin.kind === 'Agent'
  }
];

/**
 * Existing disagreements, matched as `file: rule: message`. Each entry needs
 * an owner and a reason, and fails the check once it stops matching.
 */
export const KNOWN_VIOLATIONS = [];

/** Mirrors supportsHostPlatform for one concrete system. */
export function admits(plugin, system) {
  if (plugin.families.length && !plugin.families.includes(FAMILY[system])) return false;
  return plugin.platforms ? plugin.platforms.includes(system) : FAMILY[system] !== 'mobile';
}

export async function readShippedPlugins(rootDir) {
  return scanShippedPlugins(rootDir, (file, line, rule, message) => {
    throw new Error(renderViolation({ file, line, rule, message }));
  });
}

async function scanShippedPlugins(rootDir, report) {
  const modules = resolve(rootDir, MODULES);
  const paths = await Array.fromAsync(
    glob(
      [
        '*/plugin.package.json',
        '*/*/plugin.package.json',
        'system/**/{plugin.package.json,keeco.yaml}'
      ],
      { cwd: modules }
    )
  );
  const files = new Set(paths.map((path) => path.replaceAll('\\', '/')));
  const directories = new Set([...files].map((file) => dirname(file)));
  const plugins = [];
  for (const directory of directories) {
    const path = `${directory}/plugin.package.json`;
    const manifest = `${directory}/keeco.yaml`;
    const packageFile = `${MODULES}/${path}`;
    const manifestFile = `${MODULES}/${manifest}`;
    const parts = directory.split('/');
    const [group, platform] = parts;
    const system = group === 'system';
    if (
      system &&
      (parts.length !== 3 ||
        !SYSTEMS.includes(platform) ||
        !files.has(path) ||
        !files.has(manifest))
    ) {
      report(
        files.has(manifest) ? manifestFile : packageFile,
        0,
        'system-layout',
        `expected keeco.yaml and plugin.package.json in system/<os>/<plugin>/ with os in [${SYSTEMS.join(', ')}]`
      );
      continue;
    }
    const source = await readFile(resolve(rootDir, manifestFile), 'utf8');
    let root;
    try {
      root = rootPlatforms(source, manifestFile, system);
    } catch (error) {
      if (!system) throw error;
      report(manifestFile, error.linePos?.[0]?.line ?? 1, 'system-platform', error.message);
      continue;
    }
    if (
      system &&
      (!Array.isArray(root.platforms) ||
        root.platforms.length !== 1 ||
        root.platforms[0] !== platform)
    ) {
      report(
        manifestFile,
        root.manifestLine,
        'system-platform',
        `root spec.platforms must be [${platform}] to match the system directory`
      );
      continue;
    }
    const packageSource = await readFile(resolve(rootDir, packageFile), 'utf8');
    const packageJson = JSON.parse(packageSource);
    const bundle = packageJson.keeco?.runtime?.bundle ?? {};
    const name = String(bundle.entry ?? '').replace(/^\.\//, '');
    const familyLine = packageSource.split('\n').findIndex((line) => line.includes('"platforms"'));
    plugins.push({
      name,
      packageFile,
      manifestFile,
      // Use the package identity for stable source labels and roster order across layout changes.
      sourcePrefix: system ? `${MODULES}/system-${name}/` : `${MODULES}/${directory}/`,
      families: bundle.platforms ?? [],
      familyLine: familyLine + 1,
      mobileEntry: Object.hasOwn(packageJson.exports ?? {}, `./${name}/mobile`),
      ...root
    });
  }
  return plugins.sort((a, b) =>
    a.sourcePrefix < b.sourcePrefix ? -1 : a.sourcePrefix > b.sourcePrefix ? 1 : 0
  );
}

function rootPlatforms(source, file, system) {
  const lineCounter = new LineCounter();
  const documents = parseAllDocuments(source, { lineCounter }).filter((doc) => doc.contents);
  if (system) {
    const [error] = documents.flatMap((doc) => doc.errors);
    if (error) throw error;
  }
  const resources = documents.map((doc) => ({ doc, value: doc.toJS() }));
  const owned = new Set();
  for (const { value } of resources)
    for (const [group, members] of Object.entries(value.spec?.contains ?? {}))
      for (const [alias, member] of Array.isArray(members)
        ? members.map((member) => [member, member])
        : Object.entries(members ?? {}))
        owned.add(
          `${GROUP_KIND[group]}/${(typeof member === 'object' && member?.name) || (typeof alias === 'string' ? alias : '')}`
        );
  const roots = resources.filter(
    ({ value }) => !owned.has(`${value.kind}/${value.metadata?.name}`)
  );
  if (roots.length !== 1) throw new Error(`${file}: expected one root resource`);
  const [{ doc, value }] = roots;
  const node = doc.getIn(['spec', 'platforms'], true) ?? doc.contents;
  return {
    kind: value.kind,
    platforms: value.spec?.platforms,
    manifestLine: lineCounter.linePos(node.range[0]).line
  };
}

/** The shipped plugins one host loads: every plugin whose manifest admits one of its systems. */
export function hostRoster(plugins, { systems, skips }) {
  return plugins
    .filter((plugin) => !skips?.(plugin) && systems.some((system) => admits(plugin, system)))
    .map((plugin) => plugin.name);
}

export async function runPluginPlatformCheck(rootDir) {
  const violations = [];
  const report = (file, line, rule, message) => violations.push({ file, line, rule, message });
  const plugins = await scanShippedPlugins(rootDir, report);
  for (const plugin of plugins) {
    const declared = plugin.platforms?.join(', ');
    const expected = plugin.platforms && [
      ...new Set(plugin.platforms.map((system) => FAMILY[system]))
    ];
    const agrees =
      !plugin.families.length ||
      (expected
        ? expected.length === plugin.families.length &&
          expected.every((family) => plugin.families.includes(family))
        : !plugin.families.includes('mobile'));
    if (!agrees)
      report(
        plugin.packageFile,
        plugin.familyLine,
        'runtime-family',
        expected
          ? `runtime families [${plugin.families.join(', ')}] must be [${expected.join(', ')}] to match spec.platforms [${declared}] in ${plugin.manifestFile}`
          : `the mobile runtime family needs ${plugin.manifestFile} to declare ios or android in spec.platforms`
      );
    if (
      plugin.mobileEntry &&
      !['ios', 'android'].some((system) => plugin.platforms?.includes(system))
    )
      report(
        plugin.packageFile,
        0,
        'mobile-entry',
        `exports "./${plugin.name}/mobile" but ${plugin.manifestFile} does not declare ios or android in spec.platforms`
      );
  }
  for (const { key, file } of HOSTS) {
    const source = await readFile(resolve(rootDir, file), 'utf8').catch(() => '');
    if (!source.includes(`(typeof hostRosters.${key})[number]`))
      report(
        file,
        0,
        'host-roster',
        `the ${key} host must type its plugin list against hostRosters.${key}, which build-plugin-bundles.mjs writes from spec.platforms`
      );
  }
  const known = new Set();
  for (const entry of KNOWN_VIOLATIONS) {
    const matches = violations.filter((violation) => knownKey(violation) === entry.match);
    if (matches.length) known.add(entry.match);
    else
      report(
        '<baseline>',
        0,
        'stale-known',
        `KNOWN_VIOLATIONS entry no longer matches anything: ${entry.match}`
      );
  }
  return { plugins, violations, isNew: (violation) => !known.has(knownKey(violation)) };
}

function knownKey(violation) {
  return `${violation.file}: ${violation.rule}: ${violation.message}`;
}

export function renderViolation(violation) {
  return `${violation.file}:${violation.line}: ${violation.rule}: ${violation.message}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runPluginPlatformCheck(dirname(dirname(fileURLToPath(import.meta.url))));
  const fresh = result.violations.filter(result.isNew);
  for (const violation of result.violations)
    if (!result.isNew(violation))
      console.warn(`known violation (baseline): ${renderViolation(violation)}`);
  for (const violation of fresh) console.error(renderViolation(violation));
  if (fresh.length) {
    console.error(
      `${fresh.length} plugin platform violation(s). spec.platforms in keeco.yaml is the declaration; bring the other side in line with it.`
    );
    process.exitCode = 1;
  } else
    console.log(
      `Plugin platform declarations agree for ${result.plugins.length} shipped plugins across ${HOSTS.length} host rosters.`
    );
}
