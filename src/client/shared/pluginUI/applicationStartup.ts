import type { ComponentType } from 'react';

export interface ApplicationStartup {
  useStartup?(): void;
  View?: ComponentType;
  localLink?: {
    protocol: string;
    read(path: string): string | undefined;
    View: ComponentType<{ target: string; onClose(): void }>;
  };
}
