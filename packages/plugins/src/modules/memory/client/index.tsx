import { linkeeMemConnection, linkeeMemWorkspaceSurface, memoryManagement } from '../public.js';
import type { Plugin } from '@keeco/cordis';
import type { MemoryUIHost } from './host';
import type { SurfaceProps, UIContribution } from '@keeco/shared/pluginUI/index';
export { useMemoryLibraries } from './useMemoryLibraries';
export { personalEntryError, usePersonalEntries, usePersonalEntryChange } from './personalEntries';
export { scopedMemorySections } from './sections';
export type { MemoryUIHost } from './host';

function workspaceContribution(librariesOnly: boolean): UIContribution {
  return {
    pluginKey: librariesOnly ? linkeeMemConnection.serverName : memoryManagement.key,
    version: memoryManagement.version,
    contractVersion: 1,
    ...linkeeMemWorkspaceSurface,
    load: async () => {
      const { default: Workspace } = await import('./LinkeeMemWorkspace');
      return () => <Workspace librariesOnly={librariesOnly} />;
    }
  };
}

/** An authorized MCP library can own the workspace while the embedded engine is stopped. */
export function createLinkeeMemLibraryUIPlugin(): Plugin.Object {
  return {
    name: 'linkeemem-library-ui',
    inject: ['uiSurfaces'],
    apply(ctx) {
      ctx.uiSurfaces.register(ctx, workspaceContribution(true));
    }
  };
}

/** Browser-only entry: no engine/storage imports. The host chooses this installed version. */
export function createMemoryUIPlugin(host: MemoryUIHost): Plugin.Object {
  const common = {
    pluginKey: memoryManagement.key,
    version: memoryManagement.version,
    contractVersion: 1 as const
  };
  const entries: UIContribution[] = [
    workspaceContribution(false),
    {
      ...common,
      id: 'memory.calls',
      slot: 'session.event',
      matches: (props) => props.event?.kind === 'memory',
      load: async () => {
        const { default: Records } = await import('./MemoryCallRecords');
        return ({ event }: SurfaceProps) =>
          event ? <Records sessionId={event.sessionId} itemId={event.callItemId} /> : null;
      }
    },
    {
      ...common,
      id: 'memory.preview',
      slot: 'resource.preview',
      load: async () => {
        const { CompactMemoryPanel } = await import('./CompactMemoryPanel');
        return ({ onLocationChange }: SurfaceProps) =>
          onLocationChange ? (
            <CompactMemoryPanel {...host} onLocationChange={onLocationChange} />
          ) : null;
      }
    }
  ];
  return {
    name: 'keeco-memory-ui',
    inject: ['uiSurfaces', 'slots'],
    apply(ctx) {
      ctx.slots.register({ name: 'project.panel', id: 'memory.project' }, async () => {
        const { ProjectMemory } = await import('./ProjectMemory');
        return ({ project }) => (
          <ProjectMemory
            projectId={project.id}
            active={project.active}
            onBrowse={project.onBrowse}
          />
        );
      });
      for (const entry of entries) ctx.uiSurfaces.register(ctx, entry);
    }
  };
}
