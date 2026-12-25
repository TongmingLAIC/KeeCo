import type { Plugin } from '@keeco/cordis';
import { mountAccountProvider, type ConnectorDefinition } from '@keeco/connections';
import { createFeishuDomainReaders } from './domain-readers.js';
import { createFeishuNativeCalendarConnector } from './calendar.js';
import { createFeishuCalendarWriter } from './calendar-writes.js';

export type FeishuSourceClass = 'personal' | 'enterprise';

// Official endpoint permission tables checked 2026-11-03. Alternatives accept
// an existing grant; ordering keeps a fresh consent request at the minimal read
// scope. Broad grants never make the operation writable or bypass resource ACLs.
const existingReadAlternatives: Readonly<Record<string, readonly string[]>> = {
  'feishu-documents/read-document': ['docx:document'],
  'feishu-files/list-files': ['drive:drive:readonly', 'drive:drive'],
  'feishu-data/read-sheet-range': ['sheets:spreadsheet', 'drive:drive:readonly', 'drive:drive'],
  'feishu-todos/read-task': ['task:task:write'],
  'feishu-approvals/read-instance': ['approval:instance', 'approval:approval']
};

/** Internal implementation key; selection comes from the original installed
 * resource classification, never from a model-provided data-class argument. */
export function feishuApplicationReaderId(id: string, sourceClass: FeishuSourceClass) {
  return `${id}-${sourceClass}`;
}

/** Actual Cordis children own the registrations and their disposal. These are
 * domain sources, so generic connector tool discovery and dispatch exclude them. */
export function createFeishuApplicationReadersPlugin(): Plugin.Object {
  return {
    name: '@keeco/plugins/feishu/application-readers',
    inject: ['connections'],
    async apply(ctx) {
      const calendar = createFeishuNativeCalendarConnector();
      await ctx.plugin({
        name: '@keeco/plugins/feishu/agenda',
        inject: ['connections'],
        apply(child) {
          const writer = createFeishuCalendarWriter({
            identity: 'user',
            dataClasses: ['personal-write']
          });
          mountAccountProvider(child, 'feishu', [
            {
              ...writer,
              id: 'feishu-application-calendar-write',
              applicationOnly: true,
              operations: writer.operations.map((operation) => ({
                ...operation,
                credentialIdentities: ['user'],
                requiredScopes: [],
                requiredScopeAlternatives: [operation.requiredScopes, ['calendar:calendar']]
              }))
            },
            {
              ...calendar,
              id: 'feishu-application-calendar',
              version: '1.0.0',
              applicationOnly: true,
              operations: calendar.operations.map((operation) => ({
                ...operation,
                version: '1.0.0',
                requiredScopes: [],
                requiredScopeAlternatives: [
                  operation.requiredScopes,
                  ['calendar:calendar:readonly'],
                  ['calendar:calendar']
                ],
                credentialIdentities: ['user', 'app']
              }))
            }
          ]);
        }
      });
      const domains = new Map<string, ConnectorDefinition[]>();
      for (const sourceClass of ['personal', 'enterprise'] as const) {
        const readers = createFeishuDomainReaders({
          identity: sourceClass === 'enterprise' ? 'app' : 'user',
          dataClasses: [`${sourceClass}-read`]
        });
        for (const reader of readers) {
          const definitions = domains.get(reader.id) ?? [];
          definitions.push({
            ...reader,
            id: feishuApplicationReaderId(reader.id, sourceClass),
            applicationOnly: true,
            operations: reader.operations.map((operation) => {
              const alternatives = existingReadAlternatives[`${reader.id}/${operation.id}`];
              return {
                ...operation,
                ...(alternatives
                  ? {
                      requiredScopes: [],
                      requiredScopeAlternatives: [
                        operation.requiredScopes,
                        ...alternatives.map((scope) => [scope])
                      ]
                    }
                  : {}),
                credentialIdentities: reader.id === 'feishu-approvals' ? ['app'] : ['user', 'app']
              };
            })
          });
          domains.set(reader.id, definitions);
        }
      }
      for (const [domain, definitions] of domains) {
        await ctx.plugin({
          name: `@keeco/plugins/feishu/${domain.slice('feishu-'.length)}`,
          inject: ['connections'],
          apply(child) {
            mountAccountProvider(child, 'feishu', definitions);
          }
        });
      }
    }
  };
}
