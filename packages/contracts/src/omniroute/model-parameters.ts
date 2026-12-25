import { z } from 'zod';
import { modelParameterSelectionsSchema } from '../execution-options.js';

export { modelParameterSelectionsSchema };
const { keyType: parameterId, valueType: scalar } = modelParameterSelectionsSchema;
// UI selections remain scalar; a selected modality preset may compile to a wire array.
const wireValue = z.union([scalar, z.array(scalar).min(1).max(16)]);
const destination = {
  target: z.enum(['body', 'header', 'query']),
  path: z.string().min(1).max(128),
  operation: z.enum(['set', 'remove']).optional()
};
export const modelParameterProfileSchema = z.strictObject({
  revision: z.string().trim().min(1).max(128),
  /** Transport capability, not a user-selectable generation parameter. */
  assistantReasoning: z.enum(['replay', 'omit']).optional(),
  controls: z
    .array(
      z.strictObject({
        id: parameterId,
        label: z.string().trim().min(1).max(64),
        description: z.string().max(256).optional(),
        widget: z.enum(['select', 'integer', 'toggle']),
        default: scalar.optional(),
        options: z
          .array(
            z.strictObject({
              value: z.string().trim().min(1).max(64),
              label: z.string().trim().min(1).max(64),
              description: z.string().max(256).optional()
            })
          )
          .max(32)
          .optional(),
        minimum: z.number().int().safe().optional(),
        maximum: z.number().int().safe().optional(),
        bindings: z
          .array(
            z.strictObject({
              ...destination,
              values: z.record(z.string().max(64), wireValue).optional()
            })
          )
          .min(1)
          .max(8)
      })
    )
    .max(32),
  compatibilityRules: z
    .array(
      z.strictObject({
        when: z.literal('forced_tool_choice'),
        actions: z
          .array(z.strictObject({ ...destination, value: wireValue.optional() }))
          .min(1)
          .max(8)
      })
    )
    .max(16)
    .optional()
});

export type ModelParameterProfile = z.infer<typeof modelParameterProfileSchema>;

const sessionDefaults = new Map([
  ['reasoning.effort', ['medium', 'high']],
  ['response.verbosity', ['low']]
]);

/** What a session requests when nobody chose. A service that receives no effort may run at
 * its highest level, and one that receives no verbosity answers at length. */
export function sessionParameterDefaults(
  profile: { readonly controls: readonly unknown[] } | null | undefined
): Record<string, string> {
  return Object.fromEntries(
    ((profile?.controls ?? []) as ModelParameterProfile['controls']).flatMap((control) => {
      if (control.widget !== 'select' || control.default !== undefined) return [];
      const value = sessionDefaults
        .get(control.id)
        ?.find((level) => control.options?.some((option) => option.value === level));
      return value ? [[control.id, value]] : [];
    })
  );
}

// Model packages may bind generation fields, never credentials, URL parameters or history replay.
const routeProfile = modelParameterProfileSchema
  .omit({ assistantReasoning: true })
  .refine(
    ({ controls, compatibilityRules }) =>
      controls.length > 0 &&
      controls.every(({ bindings }) => bindings.every(({ target }) => target === 'body')) &&
      !compatibilityRules?.some(({ actions }) => actions.some(({ target }) => target !== 'body')),
    'expected controls and body-only bindings and compatibility actions'
  )
  .refine(
    ({ controls }) =>
      controls.every(({ widget, options, bindings }) => {
        const choices =
          widget === 'toggle' ? ['true', 'false'] : options?.map(({ value }) => value);
        return bindings.every(
          ({ values }) =>
            !values ||
            !Object.keys(values).length ||
            !choices ||
            choices.every((key) => Object.hasOwn(values, key))
        );
      }),
    'expected a wire value for every selectable option'
  );

export const modelRouteParameterProfilesSchema = z
  .array(
    z.strictObject({
      models: z
        .array(
          z
            .string()
            .max(256)
            .regex(/^[^\s\p{Cc}*?[\]{}]+$/u)
        )
        .min(1),
      profile: routeProfile
    })
  )
  .min(1)
  .refine((groups) => {
    const ids = groups.flatMap(({ models }) => models);
    return new Set(ids).size === ids.length;
  }, 'expected a single parameter profile per model');

export function validEffortDiscovery(
  role: string,
  route: {
    discoverEffort?: true;
    endpoint: string;
    protocol: string;
    discovery: { mode: string; protocol?: string; endpoint?: string };
  }
): boolean {
  return (
    route.discoverEffort === undefined ||
    (route.discoverEffort === true &&
      role === 'language' &&
      route.protocol === 'openai.chat' &&
      route.discovery.mode === 'list' &&
      route.discovery.protocol === 'openai.models' &&
      (route.discovery.endpoint ?? route.endpoint) === route.endpoint)
  );
}
