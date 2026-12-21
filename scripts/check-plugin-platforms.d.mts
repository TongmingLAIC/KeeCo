export interface PluginPlatformViolation {
  file: string;
  line: number;
  rule: string;
  message: string;
}

export interface ShippedPlugin {
  name: string;
  kind: string;
  packageFile: string;
  manifestFile: string;
  sourcePrefix: string;
  families: string[];
  platforms?: string[];
  mobileEntry: boolean;
}

export declare function admits(plugin: ShippedPlugin, system: string): boolean;

export declare const HOSTS: {
  key: 'mobile' | 'web' | 'desktop';
  file: string;
  systems: string[];
  skips?: (plugin: ShippedPlugin) => boolean;
}[];

export declare function hostRoster(
  plugins: ShippedPlugin[],
  host: Pick<(typeof HOSTS)[number], 'systems' | 'skips'>
): string[];

export declare function readShippedPlugins(rootDir: string): Promise<ShippedPlugin[]>;

export declare function runPluginPlatformCheck(rootDir: string): Promise<{
  plugins: ShippedPlugin[];
  violations: PluginPlatformViolation[];
  isNew: (violation: PluginPlatformViolation) => boolean;
}>;

export declare function renderViolation(violation: PluginPlatformViolation): string;
