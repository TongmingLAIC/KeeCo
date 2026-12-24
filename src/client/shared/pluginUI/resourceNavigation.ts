import type { ComponentType } from 'react';
import type { LucideIcon } from 'lucide-react';

export interface ResourceSection {
  key: string;
  label: string;
  mobileLabel?: string;
  href: string;
  icon: LucideIcon;
  areaPrefix?: string;
  listed?: boolean;
  ownHeading?: boolean;
  hideMobileNavigation?: (params: URLSearchParams, owner: 'page' | 'workspace') => boolean;
}

export type ResourceNavigation = (input: {
  area: string;
  current: string;
  native: boolean;
  params: URLSearchParams;
}) =>
  | {
      sections: readonly { key: string; label: string; icon: LucideIcon; href: string }[];
      selected: string;
    }
  | undefined;

export type FilePanel = Pick<ResourceSection, 'key' | 'label' | 'mobileLabel' | 'icon'> & {
  directoryTab?: boolean;
  acceptsDraftSources?: boolean;
  navigationParam?: string;
  navigationGroups?: readonly {
    label: string;
    items: readonly { label: string; icon: LucideIcon; scene?: string }[];
  }[];
} & ({ View: ComponentType; pluginKey?: never } | { pluginKey: string; View?: never });
