import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDesktopVersion } from '../../apps/desktop/src/version.ts';
import { publishUpdates, readUpdatePlan } from './publish-updates.mjs';

function versionOf(release) {
  const version = release.tag_name?.replace(/^v/, '');
  if (release.draft !== false || !isDesktopVersion(version) || version.length > 64)
    throw new Error('Expected a published version tag');
  return version;
}

export function verifyReleaseAssets(release, plan, assets) {
  const version = versionOf(release);
  const appleVersion = version.split(/[-+]/, 1)[0];
  if (
    release.prerelease !== (plan.channel === 'beta') ||
    (plan.channel === 'stable' && version.split('+')[0].includes('-')) ||
    (plan.desktop && plan.desktop.version !== version) ||
    (plan.ios && plan.ios.version !== appleVersion) ||
    (plan.macos && plan.macos.version !== appleVersion)
  )
    throw new Error('GitHub release version or channel differs from the approved plan');

  const installers = new Map();
  for (const item of release.assets) {
    if (!/\.(dmg|pkg|exe|apk|deb|AppImage)$/i.test(item.name)) continue;
    const name = item.name.replace(/-unsigned\.exe$/, '.exe');
    if (installers.has(name)) throw new Error('Ambiguous release installer');
    installers.set(name, item);
  }
  for (const asset of assets) {
    if (!/\.(dmg|pkg|exe|apk|deb|AppImage)$/i.test(asset.name)) continue;
    const item = installers.get(asset.name);
    if (
      !asset.name.startsWith('KeeCo-' + version + '-') ||
      !item ||
      item.size !== asset.bytes ||
      item.digest !== 'sha256:' + asset.sha256
    )
      throw new Error('Installer missing or inconsistent with GitHub release: ' + asset.name);
    installers.delete(asset.name);
  }
  if (installers.size) throw new Error('GitHub contains unplanned installers');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {
    GITHUB_EVENT_PATH,
    KEECO_DOWNLOADS_ROOT: downloads,
    KEECO_RELEASE_PLANS: plans,
    KEECO_RELEASE_KEY_FILE: key
  } = process.env;
  if (!GITHUB_EVENT_PATH || !downloads || !plans || !isAbsolute(plans) || !isAbsolute(downloads))
    throw new Error('Configure absolute release plan and downloads directories');
  const { release } = JSON.parse(await readFile(GITHUB_EVENT_PATH, 'utf8'));
  // Only a pre-staged local plan may name paths or mark native update acceptance.
  const file = join(plans, 'v' + versionOf(release) + '.json');
  const plan = await readUpdatePlan(file);
  if (plan.notes === undefined && release.body) plan.notes = release.body.trim().slice(0, 2000);
  const signed = plan.desktop?.targets.some((item) => item.platform !== 'linux');
  const privateKey = key && signed ? await readFile(key) : null;
  const result = await publishUpdates({
    downloads,
    plan,
    privateKey,
    verifyOrigin: true,
    validateAssets: (assets) => verifyReleaseAssets(release, plan, assets)
  });
  console.log(JSON.stringify(result));
}
