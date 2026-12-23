import { z } from 'zod';

export const keecoCreationPlugin = {
  entryId: 'keeco-creation',
  packageKey: 'keeco-creation',
  packageName: '@keeco/plugins/authoring',
  uiKey: 'keeco.creation',
  version: '0.1.0'
} as const;

export const keecoCreationKinds = ['Skill', 'Agent', 'Plugin', 'Workflow'] as const;
export type KeeCoCreationKind = (typeof keecoCreationKinds)[number];

export interface KeeCoCreationFile {
  path: string;
  text: string;
}

export const keecoCreationEdits = z
  .array(
    z.strictObject({
      path: z.string().min(1).max(512),
      find: z.string().min(1).max(250_000),
      replace: z.string().max(250_000)
    })
  )
  .min(1)
  .max(64);

export interface KeeCoCreationRelease {
  id: string;
  kind: KeeCoCreationKind;
  title: string;
  version: string;
  resourceId: string;
  revisionId: string;
}

export type KeeCoCreationSource = Omit<KeeCoCreationRelease, 'id' | 'version'>;

export type KeeCoCreationMemberTarget =
  | { mode: 'create'; parentKey: string; kind: KeeCoCreationKind }
  | { mode: 'optimize'; memberKey: string };

export interface KeeCoCreationFileChange {
  path: string;
  before: string | null;
  after: string | null;
}

export interface KeeCoCreationAttempt {
  durationMs: number;
  promptTokens?: number;
  completionTokens?: number;
  failure?: { stage: 'json' | 'shape' | 'edit' | 'validation'; message: string };
}

export interface KeeCoCreationCandidate {
  id: string;
  createdAt: string;
  brief?: string;
  digest: string;
  kind: KeeCoCreationKind;
  title: string;
  version: string;
  baseId: string | null;
  files: KeeCoCreationFile[];
  changes: KeeCoCreationFileChange[];
  previousId?: string;
  revisionChanges?: KeeCoCreationFileChange[];
  memberChange?: {
    mode: KeeCoCreationMemberTarget['mode'];
    memberKey: string;
    changes: KeeCoCreationFileChange[];
  };
  members: { key: string; owner: string | null; title: string; kind: string; uses: string[] }[];
  operations: string[];
  dependencies: string[];
  permissions: string[];
  release: KeeCoCreationRelease | null;
  /** Host receipts; absent for candidates created before receipt collection. */
  generation?: {
    durationMs: number;
    modelCalls: number;
    repairCount: number;
    modelId?: string;
    promptTokens?: number;
    completionTokens?: number;
    usageComplete: boolean;
    attempts?: KeeCoCreationAttempt[];
  };
}
