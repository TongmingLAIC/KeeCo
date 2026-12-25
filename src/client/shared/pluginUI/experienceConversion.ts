import { optionalContribution } from './discovery';
import type {
  ConversionJob,
  ConversionJobRequest,
  ExperienceSnapshot,
  PrivateSkillDraft
} from '@keeco/shared/api/types/conversion';

export interface ExperienceConversion {
  conversionApi: {
    previewExperience: (matterId: string) => Promise<ExperienceSnapshot>;
    getSkillDraft: (skillId: string) => Promise<PrivateSkillDraft>;
    saveSkillDraft: (body: {
      skillId: string;
      expectedRevision: number;
      sourceRef: string;
      sourceDigest: string;
      content: string;
    }) => Promise<PrivateSkillDraft>;
    getJob: (id: string, signal?: AbortSignal) => Promise<ConversionJob>;
    createJob: (body: ConversionJobRequest) => Promise<ConversionJob>;
  };
}

export const experienceConversion = optionalContribution<ExperienceConversion>(
  'experience.conversion',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/experience.conversion.ts',
    { eager: true, import: 'default' }
  )
);
