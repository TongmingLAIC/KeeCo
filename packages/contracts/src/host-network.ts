import { z } from 'zod';

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export const hostNetworkTarget = z
  .string()
  .max(8192)
  .refine((value) => {
    const url = parseUrl(value);
    return (
      !!url &&
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  });

export const hostNetworkProxy = z
  .string()
  .max(2048)
  .refine((value) => {
    const url = parseUrl(value);
    return (
      !!url &&
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !url.search &&
      url.pathname === '/'
    );
  });

/** Null means the OS selected DIRECT; failures must reject, not return null. */
export const hostNetworkRoute = z.strictObject({ proxyUrl: hostNetworkProxy.nullable() });
export type HostNetworkRoute = z.infer<typeof hostNetworkRoute>;
export type HostNetworkResolver = (url: string) => Promise<HostNetworkRoute>;
