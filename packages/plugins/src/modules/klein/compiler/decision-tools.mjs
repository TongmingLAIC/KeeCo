// The native model gateway supplies the tool name. Its object arguments map to
// the upstream decision envelope before the upstream evidence validator runs.
const string = { type: 'string' };
const strings = { type: 'array', items: string, minItems: 1 };
const enumeration = (...values) => ({ type: 'string', enum: values });
const object = (properties, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false
});
const named = (keys, schema) => object(Object.fromEntries(keys.map((key) => [key, schema])));
const page = object({ path: string, open: { anyOf: [string, strings] } }, ['path']);
const field = object(
  {
    selector: string,
    state: string,
    codec: enumeration('string', 'number', 'boolean', 'json', 'strings'),
    change: enumeration('event', 'value'),
    by: enumeration('label'),
    widget: object({ path: strings, read: string, write: string, container: string })
  },
  ['codec']
);
export function decisionTools(plan, runId, identityTool) {
  const revisions = {
    run_id: enumeration(runId),
    resume_revision: { type: 'integer', enum: [0] },
    context_revision: { type: 'integer', enum: [0] }
  };
  const nodes = Object.fromEntries(
    plan.nodes.map((node) => [
      node.id,
      node.type === 'read'
        ? object({ page })
        : object(
            {
              page,
              driver: enumeration('native-form', 'controlled-react', 'ajax-button'),
              form: string,
              fields: named(Object.keys(node.fields ?? {}), field),
              submitter: string,
              navigation: enumeration('none', 'document', 'same-document'),
              form_state: enumeration('react-hook-form')
            },
            ['page', 'driver', 'form', 'fields']
          )
    ])
  );
  const bindings = object({
    schema: enumeration('mcp.bindings/2'),
    identity: object(
      {
        tool: identityTool ? enumeration(identityTool) : string,
        arguments: { type: 'object' },
        pointers: strings
      },
      ['tool', 'pointers']
    ),
    nodes: object(nodes)
  });
  const definition = (name, description, properties) => ({
    type: 'function',
    function: {
      name,
      description,
      parameters: object({ ...revisions, ...properties })
    }
  });
  return [
    definition(
      'propose_bindings',
      'Submit page bindings supported by the supplied evidence. Identity pointers are JSON Pointer strings into the projected identity response. Each evidence reference is an item ID.',
      { bindings, evidence_refs: named(['identity', ...Object.keys(nodes)], strings) }
    ),
    definition('needs_evidence', 'Identify the missing evidence required for the graph.', {
      reason: string
    }),
    definition('unsupported', 'Identify the unsupported interaction or driver.', { reason: string })
  ];
}
