import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { versionRefSchema } from './contracts.js';
const path = z
  .string()
  .max(1000)
  .refine(
    (value) =>
      !value.includes('\\') &&
      (!value || value.split('/').every((part) => part && part !== '.' && part !== '..'))
  );
const source = z.strictObject({ path: path.refine(Boolean), source: versionRefSchema });
const observed = source.extend({ generationId: z.uuidv7() });
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const dataDirectoryCompletionSchema = z.strictObject({
  version: z.literal('keeco-data-directory-completion-v1'),
  invocation: z.strictObject({
    subjectId: z.uuidv7(),
    operationId: z.uuidv7(),
    installationId: z.uuidv7(),
    releaseDigest: digest,
    sessionId: z.uuidv7().optional(),
    collectionId: z.uuidv7().optional()
  }),
  projectId: z.uuidv7(),
  projectPath: path,
  recursive: z.boolean(),
  dryRun: z.boolean(),
  before: z.strictObject({
    revision: z.number().int().nonnegative(),
    sources: z.array(observed).max(500)
  }),
  listing: z.strictObject({
    paths: z.array(path).max(500),
    skipped: z.array(path).max(2000),
    listedEntries: z.array(z.string()).max(2000),
    directories: z.array(path).min(1).max(2001)
  }),
  files: z.array(source).max(500),
  after: z
    .strictObject({
      revision: z.number().int().positive(),
      sources: z.array(observed).max(500),
      buildId: z.uuidv7(),
      buildDigest: digest,
      generationIds: z.array(z.uuidv7()).max(1000)
    })
    .nullable()
});
export type DataDirectoryCompletion = z.infer<typeof dataDirectoryCompletionSchema>;
const freeze = <T>(value: T): T => {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
};
export const invalid = () => new Error('data_directory_completion_invalid');

/** Validate internal consistency, never authenticate a caller or a receipt. */
export function parseDataDirectoryCompletion(raw: unknown): DataDirectoryCompletion {
  const facts = dataDirectoryCompletionSchema.parse(raw);
  const sortedUnique = (values: string[]) => isDeepStrictEqual(values, [...new Set(values)].sort());
  const within = (value: string) => {
    const prefix = facts.projectPath ? `${facts.projectPath}/` : '';
    return (
      value.startsWith(prefix) &&
      value.length > prefix.length &&
      (facts.recursive || !value.slice(prefix.length).includes('/'))
    );
  };
  const entries = facts.listing.listedEntries.map((value) =>
    z.tuple([path.refine(Boolean), z.string()]).parse(JSON.parse(value))
  );
  const directories = new Set([facts.projectPath]);
  const files: string[] = [],
    skipped: string[] = [];
  for (const [entry, kind] of entries) {
    if (!within(entry)) throw invalid();
    if (kind === 'directory') {
      if (facts.recursive) directories.add(entry);
    } else if (
      kind === 'file' &&
      /\.(txt|md|csv|json|jsonl|ndjson|xlsx|docx|pdf|pptx)$/i.test(entry)
    )
      files.push(entry);
    else skipped.push(entry);
  }
  if (
    !sortedUnique(facts.listing.listedEntries) ||
    new Set(entries.map(([entry]) => entry)).size !== entries.length ||
    entries.some(
      ([entry]) => !directories.has(entry.slice(0, Math.max(0, entry.lastIndexOf('/'))))
    ) ||
    !isDeepStrictEqual([...directories].sort(), facts.listing.directories) ||
    !isDeepStrictEqual(files.sort(), facts.listing.paths) ||
    !isDeepStrictEqual(skipped.sort(), facts.listing.skipped) ||
    !isDeepStrictEqual(
      facts.files.map((file) => file.path),
      facts.listing.paths
    ) ||
    !sortedUnique(facts.before.sources.map((file) => file.path)) ||
    facts.before.sources.some((file) => !within(file.path)) ||
    (facts.before.revision === 0 && facts.before.sources.length > 0) ||
    facts.dryRun !== (facts.after === null)
  )
    throw invalid();
  if (
    facts.after &&
    (facts.after.revision !== facts.before.revision + 1 ||
      !isDeepStrictEqual(
        facts.after.sources.map(({ generationId: _id, ...file }) => file),
        facts.files
      ) ||
      new Set(facts.after.generationIds).size !== facts.after.generationIds.length ||
      facts.after.sources.some((file) => !facts.after!.generationIds.includes(file.generationId)))
  )
    throw invalid();
  return freeze(facts);
}

export const dataDirectorySchema = z.strictObject({
  projectPath: z.string().max(1000).default(''),
  recursive: z.boolean().default(false),
  dryRun: z.boolean().default(true),
  collectionId: z.string().uuid().optional()
});
