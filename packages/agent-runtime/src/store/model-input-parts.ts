import { sha256Hex } from '@keeco/contracts/sha256';
import { isStorageResultLimit, type StorageTransaction } from '@keeco/storage/driver';

type Query = Pick<StorageTransaction, 'query'>;
type Fields = Record<string, unknown>;
const BATCH = 200;

const fields = (value: unknown): value is Fields =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const references = (value: unknown): readonly string[] | undefined =>
  fields(value) && Array.isArray(value['$parts']) ? (value['$parts'] as string[]) : undefined;

/** Applies `change` to the request of an input and to those of its earlier revisions. */
function withRequests(input: Fields, change: (request: Fields) => Fields): Fields {
  const entry = input['entry'];
  const revisions = fields(entry) ? entry['revisions'] : undefined;
  return {
    ...input,
    ...(fields(input['request']) ? { request: change(input['request']) } : {}),
    ...(fields(entry) && Array.isArray(revisions)
      ? {
          entry: {
            ...entry,
            revisions: revisions.map((revision: Fields) => ({
              ...revision,
              input: withRequests(revision['input'] as Fields, change)
            }))
          }
        }
      : {})
  };
}

/** The stored form of a model input, after its parts are saved in the same transaction. */
export async function storeModelInput(on: Query, runId: string, input: object): Promise<object> {
  const parts = new Map<string, string>();
  const keep = (value: unknown) => {
    const content = JSON.stringify(value);
    const digest = sha256Hex(content);
    parts.set(digest, content);
    return digest;
  };
  const stored = withRequests(input as Fields, (request) => ({
    ...request,
    ...(Array.isArray(request['messages'])
      ? { messages: { $parts: request['messages'].map(keep) } }
      : {}),
    ...(Array.isArray(request['tools']) ? { tools: { $parts: request['tools'].map(keep) } } : {})
  }));
  const digests = [...parts.keys()];
  for (let offset = 0; offset < digests.length; offset += BATCH) {
    const batch = digests.slice(offset, offset + BATCH);
    const { rows } = await on.query(
      `SELECT digest FROM agent_model_input_parts
        WHERE run_id = ? AND digest IN (${batch.map(() => '?').join(', ')})`,
      [runId, ...batch],
      'ledger.knownParts'
    );
    const known = new Set(rows.map((row) => String(row['digest'])));
    for (const digest of batch)
      if (!known.has(digest))
        await on.query(
          'INSERT INTO agent_model_input_parts (run_id, digest, content) VALUES (?, ?, ?)',
          [runId, digest, parts.get(digest)!],
          'ledger.addPart'
        );
  }
  return stored;
}

/** Restores inputs of one run from their stored form. An input stored whole is returned unchanged. */
export async function loadModelInputs<T>(
  on: Query,
  runId: string,
  inputs: readonly T[]
): Promise<T[]> {
  const digests = new Set<string>();
  const collect = (request: Fields) => {
    for (const key of ['messages', 'tools'])
      for (const digest of references(request[key]) ?? []) digests.add(digest);
    return request;
  };
  for (const input of inputs) if (fields(input)) withRequests(input, collect);
  if (!digests.size) return [...inputs];
  const parts = new Map<string, unknown>();
  const read = async (batch: readonly string[]): Promise<void> => {
    try {
      const { rows } = await on.query(
        `SELECT digest, content FROM agent_model_input_parts
          WHERE run_id = ? AND digest IN (${batch.map(() => '?').join(', ')})`,
        [runId, ...batch],
        'ledger.readParts'
      );
      for (const row of rows) parts.set(String(row['digest']), JSON.parse(String(row['content'])));
    } catch (error) {
      if (!isStorageResultLimit(error) || batch.length === 1) throw error;
      const middle = Math.floor(batch.length / 2);
      await read(batch.slice(0, middle));
      await read(batch.slice(middle));
    }
  };
  const all = [...digests];
  for (let offset = 0; offset < all.length; offset += BATCH)
    await read(all.slice(offset, offset + BATCH));
  const restore = (request: Fields) => {
    const restored = { ...request };
    for (const key of ['messages', 'tools']) {
      const listed = references(request[key]);
      if (listed)
        restored[key] = listed.map((digest) => {
          if (!parts.has(digest)) throw new Error('native_model_input_part_missing');
          return parts.get(digest);
        });
    }
    return restored;
  };
  return inputs.map((input) => (fields(input) ? (withRequests(input, restore) as T) : input));
}
