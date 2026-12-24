/** Artifact versions describe immutable build bytes, not execution permission. */
export const NATIVE_BUILD_VERSION = 'keeco-native-declaration/v1';
export const NATIVE_GRAPH_BUILD_VERSION = 'keeco-native-graph/v1';
export const NATIVE_ARTIFACT_DEPENDENCY = 'keeco-native-bundle';
export const NATIVE_BUNDLE_MAX_BYTES = 2 * 1024 * 1024;
// Source (≤2 MiB), compiled plan (≤8 MiB) and bounded reports/envelope.
export const NATIVE_GRAPH_BUNDLE_MAX_BYTES = 12 * 1024 * 1024;
export const NATIVE_VALIDATION_SUITES = [
  'workflow-static',
  'dependency-resolution',
  'policy',
  'artifact-supply-chain',
  'sandbox-conformance'
] as const;

export function nativeArtifactByteLimit(builderIdentity: string): number {
  return builderIdentity === NATIVE_GRAPH_BUILD_VERSION
    ? NATIVE_GRAPH_BUNDLE_MAX_BYTES
    : NATIVE_BUNDLE_MAX_BYTES;
}
