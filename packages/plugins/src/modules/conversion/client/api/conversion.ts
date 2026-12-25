import { apiCommand, apiQuery } from '@keeco/shared/api/client';
import {
  type ConversionJob,
  type ConversionJobRequest,
  type ExperienceSnapshot,
  type PrivateSkillDraft
} from '@keeco/shared/api/types/conversion';

const conversionJobsPath = '/api/self/v1/conversion-jobs';

export const conversionApi = {
  previewExperience: (matterId: string) =>
    apiQuery<ExperienceSnapshot>(`${conversionJobsPath}/experience`, { query: { matterId } }),
  getSkillDraft: (skillId: string) =>
    apiQuery<PrivateSkillDraft>('/api/self/v1/skill/draft', { query: { skillId } }),
  saveSkillDraft: (body: {
    skillId: string;
    expectedRevision: number;
    sourceRef: string;
    sourceDigest: string;
    content: string;
  }) => apiCommand<PrivateSkillDraft>('/api/self/v1/skill/draft', body),
  listJobs: () =>
    apiQuery<{ data: ConversionJob[] }>(conversionJobsPath).then((response) => response.data),

  getJob: (id: string, signal?: AbortSignal) =>
    apiQuery<ConversionJob>(`${conversionJobsPath}/detail`, { query: { id }, signal }),

  createJob: (body: ConversionJobRequest) => apiCommand<ConversionJob>(conversionJobsPath, body),

  cancelJob: (id: string) => apiCommand<ConversionJob>(`${conversionJobsPath}/cancel`, { id })
};
export type {
  ConversionTargetKind,
  ConversionJobStatus,
  ConversionRoute,
  ConversionJobEvent,
  ConversionJob,
  ConversionJobRequest,
  ExperienceSnapshot,
  PrivateSkillDraft
} from '@keeco/shared/api/types/conversion';
