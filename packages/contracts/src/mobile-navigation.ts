import { mobileWorkspaceSearchSchema } from './workspace-search.js';
import { z } from 'zod';
import {
  projectAssignmentSchema,
  projectCreateSchema,
  projectIdSchema,
  projectSessionBatchSchema,
  projectUpdateSchema
} from './projects.js';

/** Finite mobile navigation requests; ownership is resolved by the host. */
export const mobileNavigationPayloads = {
  'project.list': z.null(),
  'project.get': z.strictObject({ projectId: projectIdSchema }),
  'project.create': projectCreateSchema,
  'project.update': projectUpdateSchema.extend({ projectId: projectIdSchema }),
  'project.materials': z.strictObject({ projectId: projectIdSchema }),
  'project.assign': projectAssignmentSchema.extend({ sessionId: z.string().min(1).max(128) }),
  'project.sessions': z.strictObject({ projectId: projectIdSchema }),
  'project.sessionPages': projectSessionBatchSchema,
  'session.search': mobileWorkspaceSearchSchema
} as const;

export type MobileNavigationOperation = keyof typeof mobileNavigationPayloads;
