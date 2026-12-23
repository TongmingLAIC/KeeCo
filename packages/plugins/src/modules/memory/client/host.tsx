import type { ComponentType } from 'react';
import type { MemoryScope } from '@keeco/contracts';
import type { ResourceFrameProps, RuntimeHost } from '@keeco/shared/pluginUI/runtime';

export interface MemoryUIHost extends Pick<RuntimeHost, 'QueryMessage'> {
  Frame: ComponentType<ResourceFrameProps<MemoryScope>>;
}
