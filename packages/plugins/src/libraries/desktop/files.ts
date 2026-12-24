import type { RunRecord } from '@keeco/agent-runtime';
import { projectFilePathSchema } from '@keeco/contracts';
import { z } from 'zod';

export const desktopFileOperations = {
  'os.files.inspect':
    'Inspect metadata and the current version of one file in the local directory selected for this session. No file contents are returned.',
  'os.files.open':
    'Ask the desktop owner to confirm opening a file from the selected local directory in a native application. Check the returned status. Revealing a file does not open it.',
  'os.files.reveal':
    'Ask the desktop owner to confirm showing a file from the selected local directory in the system file manager.',
  'os.share.file':
    'Ask the desktop owner to confirm sharing a file from the selected local directory. The owner chooses the recipient in the system share sheet or email draft. Opening it does not confirm sending or delivery.'
} as const;

export type DesktopFileToolId = keyof typeof desktopFileOperations;
export const desktopFileToolIds = Object.freeze(
  Object.keys(desktopFileOperations) as DesktopFileToolId[]
);
export function isDesktopFileTool(id: string): id is DesktopFileToolId {
  return Object.hasOwn(desktopFileOperations, id);
}

export function localWorkspaceSession(run: RunRecord) {
  const principal = run.input.principal;
  const session = run.input.sessionContext;
  return Boolean(
    run.executionKind === 'harness' &&
    run.binding &&
    session &&
    principal?.subject.kind === 'user' &&
    principal.source === 'trusted-local' &&
    principal.localOwnerAuthentication &&
    !principal.peerAccess &&
    !principal.delegatedBy &&
    !run.parentRunId &&
    !session.parentRunId &&
    !run.binding.agent &&
    !run.binding.agentDebug &&
    !run.binding.catalogConsultation
  );
}

export const desktopFileDeclaration = {
  resourcePermission: 'projects.files.read',
  schema: z.strictObject({
    path: projectFilePathSchema.refine((path) => !/^[A-Za-z]:/u.test(path), {
      message: 'Use a path relative to the selected folder.'
    }),
    expectedVersion: z.number().int().positive().optional()
  })
} as const;
