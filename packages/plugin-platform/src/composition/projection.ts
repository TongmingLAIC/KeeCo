import type { RuntimePluginManagementEntry } from './control.js';

/** Trusted module declarations carried by the same Loader registration as its implementation. */
export interface RuntimePluginProjection {
  key: string;
  version: string;
  /** Published service with an `available` boolean; object identity defines its UI generation. */
  uiService?: string;
  /** A view with no shared UI service is owned by the current Cordis activation. */
  uiLifecycle?: 'activation';
  management?: Omit<RuntimePluginManagementEntry, 'key' | 'version'>;
}

export interface RuntimePluginSnapshot {
  key: string;
  version: string;
  management?: RuntimePluginProjection['management'];
  ui?: { active: boolean; generation: number | null };
}

export function readRuntimeProjection(value: RuntimePluginProjection): RuntimePluginProjection {
  if (
    !/^[a-z][a-z0-9.-]{0,127}$/.test(value.key) ||
    !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(value.version) ||
    (value.uiLifecycle !== undefined &&
      (value.uiLifecycle !== 'activation' || value.uiService !== undefined)) ||
    (value.uiService !== undefined && !/^[a-zA-Z][a-zA-Z0-9]{0,127}$/.test(value.uiService))
  )
    throw new Error('Invalid runtime plugin projection');
  if (
    value.management &&
    (!value.management.name ||
      !value.management.consequence ||
      !value.management.href.startsWith('/') ||
      value.management.href.startsWith('//'))
  )
    throw new Error('Invalid runtime plugin management projection');
  return {
    key: value.key,
    version: value.version,
    ...(value.uiLifecycle ? { uiLifecycle: value.uiLifecycle } : {}),
    ...(value.uiService ? { uiService: value.uiService } : {}),
    ...(value.management
      ? {
          management: {
            name: value.management.name,
            consequence: value.management.consequence,
            href: value.management.href
          }
        }
      : {})
  };
}

export function runtimeManagementEntries(
  rows: readonly { runtime?: RuntimePluginSnapshot }[]
): RuntimePluginManagementEntry[] {
  return rows.flatMap(({ runtime }) =>
    runtime?.management
      ? [
          {
            key: runtime.key,
            version: runtime.version,
            ...runtime.management
          }
        ]
      : []
  );
}
