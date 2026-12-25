import type { HTTPMethods } from 'fastify';

export interface HostFeature {
  feature: string;
  method: HTTPMethods;
  url: string;
}
