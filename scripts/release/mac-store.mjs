// Mac App Store/TestFlight uses the desktop product, with a separate signing channel.
import { spawnSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { X509Certificate } from 'node:crypto';
import { resolve } from 'node:path';

export function macProvisioningDeviceId(report, arch = process.arch) {
  const entry = report?.SPHardwareDataType?.[0];
  const id = entry?.provisioning_UDID || (arch !== 'arm64' ? entry?.platform_UUID : undefined);
  if (typeof id !== 'string' || !id.trim())
    throw new Error("Cannot read this Mac's provisioning device identifier.");
  return id.trim();
}

export function validateMacStoreProfile(profile, { appId, development, now = Date.now() }) {
  if (!['OSX', 'macOS'].includes(profile.platform))
    throw new Error(
      'A macOS provisioning profile is required; an iOS profile cannot sign the desktop app.'
    );
  if (
    !/^[A-Z0-9]{10}$/.test(profile.teamId ?? '') ||
    profile.applicationIdentifier !== `${profile.teamId}.${appId}`
  )
    throw new Error('The macOS profile must authorize the exact desktop bundle ID.');
  if (!Number.isFinite(Date.parse(profile.expires)) || Date.parse(profile.expires) <= now)
    throw new Error('The macOS provisioning profile has expired.');
  if (profile.provisionsAllDevices)
    throw new Error('A Developer ID profile cannot be used for the Mac App Store channel.');
  if (profile.development !== development)
    throw new Error(
      development
        ? 'A Mac development profile is required for local acceptance.'
        : 'A Mac App Store distribution profile is required for TestFlight.'
    );
  if (development ? !profile.devices.length : profile.devices.length > 0)
    throw new Error(
      'The profile device list does not match the requested Mac distribution channel.'
    );
  if (!profile.certificates.length)
    throw new Error('The profile contains no signing certificates.');
  return profile;
}

export function readMacStoreProfile(path) {
  const decoded = spawnSync('security', ['cms', '-D', '-i', resolve(path)], {
    maxBuffer: 4 * 1024 * 1024
  });
  if (decoded.status !== 0)
    throw new Error('Cannot decode the supplied macOS provisioning profile.');
  const field = (...keys) => {
    const result = spawnSync(
      'plutil',
      ['-extract', keys.map((k) => k.replaceAll('.', '\\.')).join('.'), 'raw', '-o', '-', '-'],
      { input: decoded.stdout, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }
    );
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
  const array = (key) => {
    const values = [];
    for (let i = 0; i < 1000; i++) {
      const value = field(key, String(i));
      if (value === undefined) break;
      values.push(value);
    }
    return values;
  };
  const devices = array('ProvisionedDevices');
  return {
    path: resolve(path),
    name: field('Name'),
    platform: field('Platform', '0'),
    teamId: field('TeamIdentifier', '0'),
    applicationIdentifier:
      field('Entitlements', 'com.apple.application-identifier') ??
      field('Entitlements', 'application-identifier'),
    expires: field('ExpirationDate'),
    // macOS debugging entitlements need not appear in a profile. Like osx-sign,
    // classify development profiles by their registered devices instead.
    development: devices.length > 0,
    provisionsAllDevices: field('ProvisionsAllDevices') === 'true',
    devices,
    certificates: array('DeveloperCertificates').map((value) =>
      new X509Certificate(Buffer.from(value, 'base64')).fingerprint.replaceAll(':', '')
    )
  };
}

export async function requireMacStoreSigning({ appId, profilePath, development }) {
  if (process.platform !== 'darwin')
    throw new Error('Mac store signing requires a macOS build host.');
  if (!profilePath)
    throw new Error(
      'Supply --provisioning-profile for the desktop macOS app; existing iOS profiles are not interchangeable.'
    );
  if (process.env.CSC_IDENTITY_AUTO_DISCOVERY === 'false')
    throw new Error('Mac store signing cannot run with identity discovery disabled.');
  const profile = validateMacStoreProfile(readMacStoreProfile(profilePath), { appId, development });
  const identities = spawnSync('security', ['find-identity', '-v'], { encoding: 'utf8' });
  if (identities.status !== 0)
    throw new Error('Cannot inspect signing identities in the keychain.');
  const candidates = [...identities.stdout.matchAll(/\b([A-F0-9]{40}) "([^"\n]+)"/g)];
  const certificateType = development
    ? /^(Apple Development|Mac Developer):/
    : /^(Apple Distribution|3rd Party Mac Developer Application):/;
  const identity = candidates.find(
    ([, fingerprint, name]) =>
      certificateType.test(name) && profile.certificates.includes(fingerprint)
  );
  if (!identity)
    throw new Error('No valid certificate/private-key pair matches the macOS profile.');
  // Use electron-builder's resolver too: it may otherwise choose a different
  // certificate with the same subject, or a different team for the installer.
  const qualifier = identity[2].slice(identity[2].indexOf(':') + 1).trim();
  const { findIdentity, isSignAllowed } =
    await import('app-builder-lib/out/codeSign/macCodeSign.js');
  if (!isSignAllowed(false))
    throw new Error(
      'electron-builder would skip signing in this environment; a Mac store build cannot continue.'
    );
  let selected;
  for (const type of development
    ? ['Mac Developer', 'Apple Development']
    : ['Apple Distribution', '3rd Party Mac Developer Application']) {
    selected = await findIdentity(type, qualifier);
    if (selected) break;
  }
  if (!selected || !profile.certificates.includes(selected.hash))
    throw new Error('electron-builder selected a certificate outside the supplied macOS profile.');
  const installer = development
    ? null
    : await findIdentity('3rd Party Mac Developer Installer', qualifier);
  if (!development && (!installer || !installer.name.endsWith(`(${profile.teamId})`)))
    throw new Error(
      'A Mac Installer Distribution certificate/private-key pair is required to sign the TestFlight PKG.'
    );
  if (development) {
    const hardware = spawnSync('system_profiler', ['SPHardwareDataType', '-json'], {
      encoding: 'utf8'
    });
    let uuid;
    try {
      // Apple silicon uses a Provisioning UDID distinct from Hardware UUID.
      uuid = macProvisioningDeviceId(JSON.parse(hardware.stdout));
    } catch {
      throw new Error("Cannot read this Mac's provisioning device identifier.");
    }
    if (!uuid || !profile.devices.some((value) => value.toLowerCase() === uuid.toLowerCase()))
      throw new Error('This Mac is not registered in the supplied development profile.');
  }
  // electron-builder rejects the certificate-type prefix and uses the same
  // qualifier to select the application and installer certificates.
  return { ...profile, identity: qualifier };
}

export function configureMacStore(config, { channel, buildNumber, signing, repo }) {
  if (!['mas', 'mas-dev'].includes(channel) || !/^[1-9]\d{0,8}$/.test(buildNumber ?? ''))
    throw new Error(
      'Mac store builds require --distribution mas/mas-dev and a positive --build-number.'
    );
  config.buildVersion = buildNumber;
  config.forceCodeSigning = true;
  config.publish = null;
  config.mac.notarize = false;
  config.mac.target = config.mac.target.map((target) => ({ ...target, target: channel }));
  config.mas = {
    sign: resolve(repo, 'scripts/release/mac-code-sign.cjs'),
    type: channel === 'mas-dev' ? 'development' : 'distribution',
    identity: signing.identity,
    provisioningProfile: signing.path,
    hardenedRuntime: false,
    entitlements: resolve(repo, 'apps/desktop/build/entitlements.mas.plist'),
    entitlementsInherit: resolve(repo, 'apps/desktop/build/entitlements.mas.inherit.plist'),
    extendInfo: { ElectronTeamID: signing.teamId },
    binaries: ['Contents/Resources/node/bin/node', 'Contents/Resources/native/system-records']
  };
  config.afterSign = resolve(repo, 'scripts/release/desktop-store-after-sign.cjs');
  return config;
}
