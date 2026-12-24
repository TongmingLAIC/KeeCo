import { optionalContribution } from './discovery';
export interface WorkMethod {
  name: string;
  scenes: readonly string[];
  steps: string;
  professional?: boolean;
}
export type MethodBlock = WorkMethod & { start: number; end: number };
export interface MemoryMethods {
  parseWorkMethod(text: string): WorkMethod | undefined;
  workMethodText(method: WorkMethod): string;
  teamMethodBlock(method: WorkMethod): string;
  teamMethodBlocks(text: string): MethodBlock[];
  splitScenes(text: string): string[];
}
export const memoryMethods = optionalContribution<MemoryMethods>(
  'memory.methods',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/memory.methods.ts',
    { eager: true, import: 'default' }
  )
);
