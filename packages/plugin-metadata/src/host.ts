export * from './hosted-plugin.js';
export * from './mobile-host.js';
export * from './host-resource.js';

/** Ports on the desktop host's native channel. Installation and operation grants are separate. */
export const desktopNativePorts = ['computer', 'terminal', 'audio', 'notifications'] as const;
