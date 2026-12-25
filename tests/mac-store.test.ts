import { expect, it } from 'vitest';
import { MacTargetHelper } from 'app-builder-lib/out/mac/MacTargetHelper.js';
import { validateConfiguration } from 'app-builder-lib/out/util/config/config.js';
import { Arch } from 'builder-util';
import {
  configureMacStore,
  validateMacStoreProfile,
  macProvisioningDeviceId
} from '../scripts/release/mac-store.mjs';

const profile = {
  platform: 'OSX',
  teamId: 'TEAM123456',
  applicationIdentifier: 'TEAM123456.com.keeco.desktop',
  expires: '2030-01-01T00:00:00Z',
  development: false,
  devices: [],
  certificates: ['certificate']
};
const options = { appId: 'com.keeco.desktop', development: false, now: Date.parse('2026-10-29') };

it('uses the provisioning UDID rather than the hardware UUID for Apple silicon', () => {
  expect(
    macProvisioningDeviceId(
      {
        SPHardwareDataType: [
          { provisioning_UDID: 'registered-device', platform_UUID: 'different-hardware-id' }
        ]
      },
      'arm64'
    )
  ).toBe('registered-device');
  expect(() =>
    macProvisioningDeviceId(
      { SPHardwareDataType: [{ platform_UUID: 'different-hardware-id' }] },
      'arm64'
    )
  ).toThrow('provisioning');
  expect(
    macProvisioningDeviceId({ SPHardwareDataType: [{ platform_UUID: 'intel-device' }] }, 'x64')
  ).toBe('intel-device');
});

it('refuses iOS, expired, wildcard and wrong-channel profiles before building', () => {
  expect(validateMacStoreProfile(profile, options)).toBe(profile);
  expect(() =>
    validateMacStoreProfile({ ...profile, provisionsAllDevices: true }, options)
  ).toThrow('Developer ID');
  expect(() => validateMacStoreProfile({ ...profile, platform: 'iOS' }, options)).toThrow('macOS');
  expect(() => validateMacStoreProfile({ ...profile, expires: '2025-01-01' }, options)).toThrow(
    'expired'
  );
  expect(() =>
    validateMacStoreProfile({ ...profile, applicationIdentifier: 'TEAM123456.*' }, options)
  ).toThrow('exact desktop');
  expect(() => validateMacStoreProfile({ ...profile, development: true }, options)).toThrow(
    'distribution'
  );
  expect(() => validateMacStoreProfile({ ...profile, devices: ['mac'] }, options)).toThrow(
    'device list'
  );
  expect(() => validateMacStoreProfile({ ...profile, certificates: [] }, options)).toThrow(
    'certificates'
  );
});

it.each(['mas', 'mas-dev'] as const)(
  'keeps desktop runtime resources and requires Apple signing for %s',
  async (channel) => {
    const resources = [
      { from: '/built/client', to: 'dist/client' },
      { from: '/built/backend', to: 'backend' },
      { from: '/built/node', to: 'node' }
    ];
    const config = configureMacStore(
      {
        appId: 'com.keeco.desktop',
        files: ['dist/**/*'],
        extraResources: resources,
        mac: { target: [{ target: 'dmg', arch: ['arm64'] }], notarize: true },
        publish: { provider: 'generic', url: 'https://downloads.example.test' }
      },
      {
        channel,
        buildNumber: '19',
        signing: {
          path: '/owned/profile',
          identity: 'Example (TEAM123456)',
          teamId: profile.teamId
        },
        repo: '/source'
      }
    );
    expect(config.appId).toBe('com.keeco.desktop');
    expect(config.extraResources).toBe(resources);
    expect(config.mac.target).toEqual([{ target: channel, arch: ['arm64'] }]);
    expect(config.mas.type).toBe(channel === 'mas-dev' ? 'development' : 'distribution');
    expect(config.mac.notarize).toBe(false);
    expect(config.forceCodeSigning).toBe(true);
    expect(config.publish).toBeNull();
    expect(config.buildVersion).toBe('19');
    await validateConfiguration(config, { isEnabled: false } as never);
    // Exercise the installed builder's actual path and entitlement resolution.
    // Resources are relative to the .app, not to its Contents directory.
    const helper = new MacTargetHelper({
      resourceList: Promise.resolve([]),
      expandArch: (path: string) => [path],
      config: {},
      platformSpecificBuildOptions: {}
    } as never);
    const signOptions = await helper.buildSignOptions(
      '/package/KeeCo.app',
      { name: 'Example (TEAM123456)', hash: 'test-certificate' },
      config.mas.type,
      true,
      config.mas,
      undefined,
      Arch.arm64
    );
    expect(signOptions.binaries).toContain('/package/KeeCo.app/Contents/Resources/node/bin/node');
    expect(signOptions.binaries).toContain(
      '/package/KeeCo.app/Contents/Resources/native/system-records'
    );
    expect(
      signOptions.optionsForFile!('/package/KeeCo.app/Contents/Resources/node/bin/node')
        .entitlements
    ).toBe(config.mas.entitlementsInherit);
    expect(signOptions.optionsForFile!('/package/KeeCo.app').entitlements).toBe(
      config.mas.entitlements
    );
  }
);
