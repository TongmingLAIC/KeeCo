import type { RuntimePluginManagementEntry } from '@keeco/plugin-platform/composition/portable';
import { memoryManagement as declaration } from './public.js';
export const memoryManagement = declaration satisfies RuntimePluginManagementEntry;
export { memoryProjection } from './public.js';
