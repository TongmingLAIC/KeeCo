import { optionalContribution } from './discovery';
import type { UseQueryResult } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { ApiError } from '@keeco/shared/api/errors';
import type {
  SkillHubAcquisitionPreview,
  SkillHubAcquisitionView,
  SkillHubDetail,
  SkillHubInstalledView
} from '@keeco/shared/api/types/skillHub';
type Asset = {
  sourceKey: string;
  remoteAssetId: string;
  version?: string;
};
type SkillInstallStart =
  | {
      acquisitionIds: string[];
    }
  | {
      packageUrl: string;
    }
  | Asset
  | 'search';
interface Props {
  start: SkillInstallStart;
  scope: string;
  disabledReason?: string;
  additionalSource?: ReactNode;
  onClose(): void;
  onInstalled?(skillId: string, revisionId: string): Promise<void>;
}
type QueryOptions<T> = Omit<
  import('@tanstack/react-query').UseQueryOptions<T, ApiError>,
  'queryKey' | 'queryFn'
>;

export interface SkillInstallation {
  useSkillHubInstalled(
    options?: QueryOptions<SkillHubInstalledView[]>
  ): UseQueryResult<SkillHubInstalledView[], ApiError>;
  skillHubApi: {
    uninstall: (skillId: string) => Promise<{
      data: {
        uninstalled: boolean;
      };
    }>;
    detail: (
      sourceKey: string,
      remoteAssetId: string
    ) => Promise<{
      data: SkillHubDetail;
    }>;
    previewAcquisition: (body: {
      sourceKey: string;
      remoteAssetId: string;
      version: string;
    }) => Promise<{
      data: SkillHubAcquisitionPreview;
    }>;
    confirmMany: (acquisitionIds: string[]) => Promise<{
      data: SkillHubAcquisitionView[];
    }>;
  };
  SessionSkillInstall(props: Props): React.ReactNode;
}

export const skillInstallation = optionalContribution<SkillInstallation>(
  'skill.installation',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/skill.installation.ts',
    { eager: true, import: 'default' }
  )
);
