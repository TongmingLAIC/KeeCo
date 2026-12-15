/** `{ host: [source, …] }` → sorted lines; hosts without any named source are dropped. */
export function refusedImageHostLines(
  refused: unknown
): Array<[host: string, sources: string[]]>;

/** One popup question per refused host, kept at or under the 160-character limit. */
export function refusedImageHostQuestion(what: string, host: string, names: string[]): string;
