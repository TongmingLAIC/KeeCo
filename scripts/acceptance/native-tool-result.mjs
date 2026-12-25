/** The JSON of a tool result. A session writes the receipt locator after it, then one long text
 * of the value as it is, or the definitions a load brought. */
export function nativeToolResultJson(content) {
  const text =
    typeof content === 'string' ? content : content.map((item) => item.text ?? '').join('');
  const withoutLocator = (value) => value.replace(/ ?Receipt callId: "(?:[^"\\]|\\.)*"$/, '');
  const [head, ...rest] = text.split('\n\n');
  if (!rest.length) return withoutLocator(text);
  try {
    return JSON.stringify(
      JSON.parse(withoutLocator(head), (_key, value) =>
        value === '(below)' ? rest.join('\n\n') : value
      )
    );
  } catch {
    return withoutLocator(text);
  }
}

/** Tools a model may call: the tool list and the definitions loaded into the conversation. */
export function callableTools(body) {
  const loaded = (body.messages ?? []).flatMap(({ content }) => {
    const text =
      typeof content === 'string'
        ? content
        : (content ?? []).map((item) => item.text ?? '').join('\n');
    const [, definitions] = text.split('Tool definitions. Call each through tools.call');
    return (definitions ?? '')
      .split('\n')
      .filter((line) => line.startsWith('{"name":'))
      .map((line) => {
        const { name, ...definition } = JSON.parse(line);
        return {
          type: 'function',
          function: { name: name.replace(/[^a-zA-Z0-9_-]/g, '_'), ...definition }
        };
      });
  });
  const listed = body.tools ?? [];
  const names = new Set(listed.map((tool) => tool.function?.name ?? tool.name));
  return [
    ...listed,
    ...loaded.filter(({ function: { name } }) => !names.has(name) && names.add(name))
  ];
}
/** The calls of the conversation under the names `callableTools` gives. */
export const callsOf = (body) =>
  (body.messages ?? [])
    .flatMap((message) => message.tool_calls ?? [])
    .map(({ function: call }) => {
      if (call.name !== 'tools_call') return call;
      const target = JSON.parse(call.arguments);
      return {
        name: target.name.replace(/[^a-zA-Z0-9_-]/g, '_'),
        arguments: JSON.stringify(target.arguments)
      };
    });
export const callableToolNames = (body) => callableTools(body).map((tool) => tool.function.name);
