/**
 * @keeco/computer-use-cua — cua-driver adapter (WP08 minimal vertical).
 *
 * Driver-side package: CLI transport + Provider implementation. Business
 * lifecycle (leases, admission, resource rows, tool surfaces) lives in
 * @keeco/computer-use; this package only maps contracts onto the pinned
 * binary (scripts/interaction/driver-manifest.json).
 */

export {
  CUA_EXIT_OK,
  CUA_EXIT_TOOL_ERROR,
  CUA_EXIT_PERMISSIONS_PENDING,
  extractJsonPayload,
  CuaDriverCliClient,
  type CuaCallFailure,
  type CuaCallResult,
  type CuaDriverCliDeps
} from './cli-client.js';
export { CuaProvider, type CuaProviderDeps } from './provider.js';
export {
  verifyDriverInstallation,
  type DriverVerification,
  type DriverVerificationReason
} from './verify.js';

export { NativeComputerClient } from './native-client.js';
