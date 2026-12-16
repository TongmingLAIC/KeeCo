import type { KeyObject } from 'node:crypto';
import type { ConsoleRelease } from '../apps/api/src/console-releases.js';

type ConsoleBuild = Pick<ConsoleRelease, 'key'> &
  Partial<Pick<ConsoleRelease, 'version' | 'menu' | 'installationId'>> & {
    privateKey: KeyObject;
  } & (Pick<ConsoleRelease, 'script' | 'external'> | { script?: never; external?: never });

export function packConsoleRelease(options: ConsoleBuild): Promise<Buffer>;
export function publishConsoleRelease(
  options: ConsoleBuild & { directory?: string }
): Promise<ConsoleRelease>;
