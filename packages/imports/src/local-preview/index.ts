// Portable entry points for inspecting selected files before uploading any package bytes.
export { parseAgentPluginPackage } from './standard/package.js';
export { parseStandaloneSkillPackage } from './standard/standalone.js';
export { trustedServiceComponent } from './standard/trusted-service.js';
export { bundleStandardMembers, toBundlePackageSupply } from './bundle.js';
export { assembleManifestPackage } from './manifest-assembly.js';
export { manifestPackageSupply, UnsupportedManifestTarget } from './manifest-target.js';

export type { ManifestInstallIndex, ManifestInstallMember } from './manifest-install.js';
export { manifestInstallIndex } from './manifest-install.js';
export { assertPluginRequirementRanges } from '@keeco/imports/manifest';
export { matchesManifestRelease, manifestUses } from './manifest-assembly.js';
export { agentPluginResourceNames } from './agent-plugin-manifest.js';
