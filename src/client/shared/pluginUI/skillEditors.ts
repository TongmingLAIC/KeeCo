import { optionalContribution } from './discovery';
import type { PaginationMeta } from '@keeco/shared';
import type { ListResponse } from '@keeco/shared/api/types';
import type { QueryOpts } from '@keeco/shared/hooks/querySupport';
import type {
  ApiError,
  CreateTenantSkillRequest,
  RevokeTenantSkillRevisionRequest,
  TenantSkillRevisionRevocationView,
  TenantSkillRevisionView,
  TenantSkillView
} from '@keeco/shared/api';
import type { UseMutationOptions, UseQueryResult, UseMutationResult } from '@tanstack/react-query';
interface SkillRevisionEditorModalProps {
  open: boolean;
  inline?: boolean;
  skill: TenantSkillView | null;
  onClose: () => void;
}

export interface SkillEditors {
  SKILL_INSTRUCTION_LIMIT_BYTES: number;
  byteSize(content: string): number;
  useTenantSkillRevision(
    revisionId: string | undefined,
    options?: QueryOpts<TenantSkillRevisionView>
  ): UseQueryResult<TenantSkillRevisionView, ApiError>;
  useCreateTenantSkill(
    options?: UseMutationOptions<TenantSkillView, ApiError, CreateTenantSkillRequest>
  ): UseMutationResult<TenantSkillView, ApiError, CreateTenantSkillRequest, unknown>;
  useRevokeTenantSkillRevision(
    options?: UseMutationOptions<
      TenantSkillRevisionRevocationView,
      ApiError,
      {
        revisionId: string;
      } & RevokeTenantSkillRevisionRequest
    >
  ): UseMutationResult<
    TenantSkillRevisionRevocationView,
    ApiError,
    {
      revisionId: string;
    } & RevokeTenantSkillRevisionRequest,
    unknown
  >;
  tenantSkillsApi: {
    getSkill: (id: string) => Promise<TenantSkillView>;
    listSkillRevisions: (
      id: string
    ) => Promise<
      ListResponse<Pick<TenantSkillRevisionView, 'id' | 'revisionNumber'>, PaginationMeta>
    >;
    readSkillAsset: (digest: string, revisionId?: string, editorScope?: string) => Promise<string>;
  };
  OpenSkillImportDrawer(props: { open: boolean; onClose: () => void }): React.ReactNode | null;
  SkillProfileEditor(props: { skill: TenantSkillView }): React.ReactNode;
  SkillRevisionEditorModal(props: SkillRevisionEditorModalProps): React.ReactNode;
}

export const skillEditors = optionalContribution<SkillEditors>(
  'skill.editors',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/skill.editors.ts',
    { eager: true, import: 'default' }
  )
);
