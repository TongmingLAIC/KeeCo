/**
 * @keeco/computer-use — the computer family's capability package (WP08
 * minimal vertical): provider registry and the service composing the WP03
 * lifecycle + WP04 authority with the cua driver. The fixed tool whitelist
 * and the plugin bundle/Cordis lifecycle live in the computer builtin module
 * (`@keeco/plugins/computer-use`), which composes this package.
 */

export { ProviderRegistry } from './registry.js';
export {
  ComputerUseService,
  CAPACITY_OCCUPYING_STATUSES,
  type ComputerUseServiceDeps,
  type OpenResult,
  type RunContext
} from './service.js';
