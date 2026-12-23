import { mcpRegistrationDocumentSchema } from '@keeco/contracts';
import {
  MCP_SCHEMA,
  PLUGIN_SCHEMA,
  parseAgentPluginPackage,
  toStandardPackageSupply
} from '@keeco/imports';
import { StandardPluginError, type StandardActor } from '@keeco/plugin-platform';
import providers, { type McpPreset } from '@keeco/plugins/composition/bindings/mcp.presets';
import { createHash } from 'node:crypto';
import { z } from 'zod';

const presets: readonly McpPreset[] = providers;
if (new Set(presets.map((item) => item.integration)).size !== presets.length)
  throw new Error('Duplicate MCP preset');
export const customMcpSchema = mcpRegistrationDocumentSchema.extend({
  idempotencyKey: z.string().min(1).max(160),
  integration: z
    .string()
    .refine((value) => presets.some((item) => item.integration === value))
    .optional(),
  includeSkill: z.literal(true).optional()
});

export type CustomMcpRegistration = z.infer<typeof customMcpSchema>;

export function isStandaloneMcpInstallation(packageKey: string, installationKey: string) {
  return (
    /^custom-mcp-[a-f0-9]{40}$/.test(packageKey) && installationKey === packageKey + ':install'
  );
}

type Server = CustomMcpRegistration['mcpServers'][string];
function connectionConfig(value: Server) {
  return 'command' in value
    ? { type: 'stdio' as const, command: value.command, args: value.args ?? [] }
    : {
        type: value.type === 'sse' ? ('sse' as const) : ('streamable-http' as const),
        url: value.url
      };
}

/** Each entry has a separate installation and approval. The first receipt also fences edits to the full document. */
export function customMcpSupplies(actor: StandardActor, input: CustomMcpRegistration) {
  const rows = Object.keys(input.mcpServers)
    .sort()
    .map((name) => [name, input.mcpServers[name]!] as const);
  const documentDigest =
    rows.length > 1
      ? createHash('sha256')
          .update(
            JSON.stringify([
              input.integration,
              input.includeSkill,
              rows.map(([name, server]) => [name, connectionConfig(server)])
            ])
          )
          .digest('hex')
      : undefined;
  return rows.map(([name, server], position) => ({
    server,
    ...customMcpSupply(
      actor,
      { ...input, mcpServers: { [name]: server } },
      position,
      documentDigest
    )
  }));
}

export function customMcpSupply(
  actor: StandardActor,
  input: CustomMcpRegistration,
  position = 0,
  documentDigest?: string
) {
  const suffix = createHash('sha256')
    .update(
      JSON.stringify([
        actor.tenantId,
        actor.subjectKind,
        actor.subjectId,
        input.idempotencyKey,
        ...(position ? [position] : [])
      ])
    )
    .digest('hex')
    .slice(0, 40);
  const packageKey = `custom-mcp-${suffix}`;
  const rows = Object.entries(input.mcpServers);
  if (rows.length !== 1) throw new StandardPluginError('invalid_package', 'Expected one server');
  const [name, first] = rows[0]!;
  if (first.type === 'sse')
    throw new StandardPluginError('invalid_package', 'Expected Streamable HTTP or stdio');
  const matches = presets.filter((item) =>
    input.integration ? input.integration === item.integration : item.recognizes(name)
  );
  if (matches.length > 1) throw new StandardPluginError('invalid_package', 'Ambiguous MCP preset');
  const preset = matches[0];
  const library = !!preset;
  if (library && (!('url' in first) || new URL(first.url).search))
    throw new StandardPluginError('invalid_package', 'Expected one preset HTTP endpoint');
  if (input.includeSkill) {
    if (!library || !('url' in first) || documentDigest)
      throw new StandardPluginError('invalid_package', 'A Skill requires a plugin preset');
    return {
      supply: preset.configure(packageKey, name, first.url),
      packageKey,
      name,
      library
    };
  }
  const mcpServers = {
    [preset?.integration ?? 'service']: connectionConfig(first)
  };
  const parsed = parseAgentPluginPackage({
    market: 'agent-plugins',
    files: [
      {
        path: 'plugin.json',
        content: Buffer.from(
          JSON.stringify({
            $schema: PLUGIN_SCHEMA,
            name: packageKey,
            version: '1.0.0',
            description: name,
            ...(library ? { keywords: [preset.keyword] } : {}),
            ...(library || documentDigest
              ? {
                  extensions: {
                    'cn.ac.tlaic.keeco': {
                      ...(library
                        ? {
                            i18n: {
                              defaultLocale: 'zh-CN',
                              translations: { 'zh-CN': { name } }
                            }
                          }
                        : {}),
                      ...(documentDigest ? { mcpRegistrationDigest: documentDigest } : {})
                    }
                  }
                }
              : {})
          })
        )
      },
      {
        path: 'mcp.json',
        content: Buffer.from(
          JSON.stringify({
            $schema: MCP_SCHEMA,
            mcpServers
          })
        )
      }
    ]
  });
  if (!parsed.ok) throw new StandardPluginError('invalid_package', 'Invalid MCP endpoint');
  const supply = toStandardPackageSupply(parsed.pkg);
  if (supply.components.length !== 1 || supply.components[0]?.kind !== 'mcp-server')
    throw new StandardPluginError('invalid_package', 'Invalid MCP endpoint');
  return { supply, packageKey, name, library };
}
