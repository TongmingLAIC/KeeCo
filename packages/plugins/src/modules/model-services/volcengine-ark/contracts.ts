import type {
  ModelServiceEndpointId,
  BuiltinModelServiceId,
  ModelServiceSetupId
} from '@keeco/contracts/omniroute/model-service-setup';

export const arkModelServiceId = 'Model/keeco/volcengine-ark' satisfies BuiltinModelServiceId;
export const arkConnectionPresets = [
  'volcengine-ark',
  'volcengine-coding-plan'
] as const satisfies readonly ModelServiceSetupId<typeof arkModelServiceId>[];
export type ArkConnectionPreset = (typeof arkConnectionPresets)[number];
export type ArkConnectionEndpoint = ModelServiceEndpointId<typeof arkModelServiceId>;

export const arkConnectionApiPath = '/api/self/v1/maas/providers/ark';

export interface ArkConnectionProfile {
  readonly name: string;
  readonly region: string;
  readonly project: string;
}

export type ArkAuthorizationState = { readonly id: string } & (
  | { readonly status: 'authorizing' }
  | { readonly status: 'ready'; readonly profiles: readonly ArkConnectionProfile[] }
  | { readonly status: 'failed'; readonly reason: 'cli-missing' | 'login-failed' | 'no-profiles' }
);
