export type RefusedImageHosts = Record<string, string[]> | null | undefined;

export function refusedImageHostLines(
  refused: RefusedImageHosts
): Array<[host: string, sources: string[]]>;
export function refusedImageHostQuestion(what: string, host: string, names: string[]): string;
export function deliveredSummary(
  what: string,
  title: string,
  itemCount: number,
  sources: string[]
): string;
export function refusedImageHostsNotice(
  refused: RefusedImageHosts,
  what?: string,
  summary?: string
): string;
