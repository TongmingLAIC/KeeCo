import { readFile } from 'node:fs/promises';
import { text } from 'node:stream/consumers';
import yaml from 'js-yaml';
import { z } from 'zod';
import { defaultEnterpriseNameSchema } from '../../packages/config/src/default-enterprise.ts';
import { downloadPublisherSchema } from '../../packages/contracts/src/download-publisher.ts';

const enterpriseSchema = z.object({
  defaultEnterpriseOrigin: downloadPublisherSchema.shape.origin.max(2048),
  defaultEnterpriseName: defaultEnterpriseNameSchema.optional()
});

export async function readDefaultEnterprise(path = process.env.KEECO_CLIENT_CONFIG) {
  if (path === undefined) return undefined;
  let personal;
  try {
    const source = path === '-' ? await text(process.stdin) : await readFile(path, 'utf8');
    personal = yaml.load(source)?.personal;
  } catch {
    // YAML diagnostics can include nearby credentials from the operator's file.
    throw new Error('Cannot read KEECO_CLIENT_CONFIG. Check the file and YAML syntax.');
  }
  const parsed = enterpriseSchema.safeParse(personal);
  if (!parsed.success)
    throw new Error(
      parsed.error.issues[0].path[0] === 'defaultEnterpriseName'
        ? 'KEECO_CLIENT_CONFIG requires personal.defaultEnterpriseName to be a single line of 1–80 characters without control characters.'
        : 'KEECO_CLIENT_CONFIG requires personal.defaultEnterpriseOrigin as a canonical HTTPS origin.'
    );
  return parsed.data;
}
