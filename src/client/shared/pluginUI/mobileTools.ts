import type { ComponentType } from 'react';

export interface MobileToolPanelProps {
  identity: string;
  onClose(): void;
  WebPluginSheet: ComponentType<{ title: string; packageKey: string; onClose(): void }>;
}

export type MobileTool = {
  id: string;
  group: 'common' | 'more';
  icon: string;
  searchOrder?: number;
  title(): string;
  Description: ComponentType<{ identity: string }>;
  available?(unavailableFeatures: readonly string[]): boolean;
} & (
  | { to: string; returnTo?: 'settings' | 'market'; Panel?: never }
  | { Panel: ComponentType<MobileToolPanelProps>; to?: never; returnTo?: never }
);

export interface MobileBanner {
  section: string;
  icon: string;
  useContent(): { to: string; title: string; meta: string; description: string };
}
