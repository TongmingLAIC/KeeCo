import { z } from 'zod';
import { createHash } from 'node:crypto';

/** A usable first-party pure tool, shipped as immutable native Cordis bytes.
 * Human calls have no external effect; this is not an arbitrary-plugin bypass. */
export const TEXT_PACKAGE_NAME = '@keeco/text-tools';
export const TEXT_PACKAGE_VERSION = '1.0.0';
export const TEXT_TOOL_NAME = 'text.normalize';
const entries = [{ id: 'keeco-text-tools', name: TEXT_PACKAGE_NAME }];
const manifest = {
  name: TEXT_PACKAGE_NAME,
  version: TEXT_PACKAGE_VERSION,
  type: 'module',
  main: 'index.js',
  keeco: { runtime: { schemaVersion: 1, bundle: { patch: ['cordis.patch.yml'] } } },
  entries
};
const source = `export default {
  name: 'keeco-text-tools',
  inject: ['tools'],
  apply(ctx, config = {}) {
    const form = config.form ?? 'NFKC';
    const casing = config.casing ?? 'preserve';
    if (!['NFC', 'NFKC'].includes(form) || !['preserve', 'lower', 'upper'].includes(casing))
      throw new Error('invalid text normalization configuration');
    ctx.tools.register({
      name: 'text.normalize',
      sideEffect: 'none',
      description: 'Normalize Unicode and whitespace in text using this installation configuration.',
      parameters: { type: 'object', properties: { text: { type: 'string', maxLength: 100000 } }, required: ['text'], additionalProperties: false },
      output: { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false }, render: (_args, value) => [{ type: 'text', text: value.text }] },
      async execute(args) {
        let text = args.text.normalize(form).trim().replace(/\\s+/gu, ' ');
        if (casing === 'lower') text = text.toLowerCase();
        if (casing === 'upper') text = text.toUpperCase();
        return { text };
      }
    });
  }
};
`;
export const textPackageFiles = [
  { path: 'index.js', bytes: Buffer.from(source) },
  { path: 'cordis.patch.yml', bytes: Buffer.from(JSON.stringify([{ insert: entries }])) },
  {
    path: 'package.json',
    bytes: Buffer.from(JSON.stringify(manifest))
  }
] as const;
export const TEXT_CONTENT_DIGEST = (() => {
  const hash = createHash('sha256');
  for (const file of [...textPackageFiles].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const name = Buffer.from(file.path, 'utf8');
    const frame = Buffer.alloc(16);
    frame.writeBigUInt64BE(BigInt(name.byteLength), 0);
    frame.writeBigUInt64BE(BigInt(file.bytes.byteLength), 8);
    hash.update(frame).update(name).update(file.bytes);
  }
  return hash.digest('hex');
})();
export const TEXT_PACKAGE_DIGEST = `sha256:${TEXT_CONTENT_DIGEST}`;
export const textPackageRegistration = {
  sourceNamespace: 'keeco',
  packageKey: 'text-tools',
  version: TEXT_PACKAGE_VERSION,
  digest: TEXT_PACKAGE_DIGEST,
  kind: 'tool',
  trust: 'trusted',
  dependencies: [],
  manifest
} as const;

export const TEXT_ENTRY_ID = entries[0]!.id;
export const TEXT_PACKAGE_KEY = textPackageRegistration.packageKey;
export const operationDescription = '通过已授权的 Cordis 文本插件规范化 Unicode、空白和大小写。';
export const displayName = '文本规范化';

export function matchesPackage(pkg: {
  sourceNamespace: string;
  packageKey: string;
  version: string;
  digest: string;
  contentDigest?: string | undefined;
}) {
  return (
    pkg.sourceNamespace === textPackageRegistration.sourceNamespace &&
    pkg.packageKey === TEXT_PACKAGE_KEY &&
    pkg.version === TEXT_PACKAGE_VERSION &&
    pkg.digest === TEXT_PACKAGE_DIGEST &&
    pkg.contentDigest === TEXT_CONTENT_DIGEST
  );
}

export const inputSchema = {
  type: 'object',
  properties: { text: { type: 'string', maxLength: 100000 } },
  required: ['text'],
  additionalProperties: false
};

export const fields = z.strictObject({
  form: z.enum(['NFC', 'NFKC']),
  casing: z.enum(['preserve', 'lower', 'upper'])
});
export const defaultValues = fields.parse({ form: 'NFKC', casing: 'preserve' });
export const overlay = z
  .array(z.strictObject({ id: z.literal(TEXT_ENTRY_ID), config: fields.partial().optional() }))
  .max(1);
