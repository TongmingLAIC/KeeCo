import type { ComputerIntegration } from '../../../composition/slots/computer.integration.js';
import { COMPUTER_TOOL_WHITELIST, createComputerUseToolAccess } from '../tools.js';
import { defineComputerUsePlugin } from '../plugin.js';
import { computerRegistration } from '../capabilities/computer.registration.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { computerNativeToolSpecs } from '../capabilities/computer.native.js';
import {
  CuaProvider,
  NativeComputerClient,
  CuaDriverCliClient,
  verifyDriverInstallation
} from '@keeco/computer-use-cua';
import { defineComputerProviderPlugin, type ComputerProviderPlugin } from '../provider-plugin.js';
import type {
  ComputerDriver,
  ComputerMount
} from '../../../composition/slots/computer.integration.js';
// Matches scripts/interaction/driver-manifest.json. Discovery never launches an
// arbitrary installation, grants TCC or silently falls back to desktop capture.
const installedDriver = () => ({
  driverBinary: join(homedir(), 'Applications/KeeComputerUse.app/Contents/Resources/cua-driver'),
  driverSocket: join(homedir(), 'Library/Application Support/KeeCo/ComputerUse/driver.sock'),
  driverSha256: '56bc881744bfb956d44386e6f6ccb2f6fc7f5cef47be25cc056e08265cdf4c7d',
  driverVersion: '0.34.1'
});

function mount(plugin: ComputerProviderPlugin<ComputerDriver>): ComputerMount {
  return Object.assign(plugin, {
    registration: (tools?: Parameters<typeof computerRegistration>[1]) =>
      computerRegistration(plugin, tools),
    contributions: (fiber: import('@keeco/cordis').Fiber) => fiber.ctx.computerUse.contributions
  });
}
const value: ComputerIntegration = {
  tools: COMPUTER_TOOL_WHITELIST,
  nativeTools: computerNativeToolSpecs,
  bind: createComputerUseToolAccess,

  installedDriver,
  verify: verifyDriverInstallation,
  nativeClient: (...args) => new NativeComputerClient(...args),
  fixtureClient: (options) => new CuaDriverCliClient(options),
  driver: (options) => new CuaProvider(options),
  createProvider: (options, registry) => mount(defineComputerProviderPlugin(options, registry)),
  create: async (options, registry) => mount(await defineComputerUsePlugin(options, registry))
};
export default { order: 0, value };
