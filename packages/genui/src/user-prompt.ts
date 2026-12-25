/** A2UI node IDs are protocol-local labels, not persisted entity IDs. */
export function userPromptJsonl(question: string, choices: string[]): string {
  const surfaceId = 'conversation';
  const button = (id: string, label: string, text: unknown, variant = 'default') => [
    { id: id + '-label', component: 'Text', text: label },
    {
      id,
      component: 'Button',
      child: id + '-label',
      variant,
      ...(id === 'send'
        ? {
            checks: [
              {
                condition: {
                  call: 'regex',
                  args: { value: { path: '/answer' }, pattern: '\\S' },
                  returnType: 'boolean'
                },
                message: '写一点想说的，或直接选上面的回答。'
              }
            ]
          }
        : {}),
      action: { event: { name: 'session.input', context: { text } } }
    }
  ];
  return [
    {
      version: 'v0.9',
      createSurface: {
        surfaceId,
        catalogId: 'https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json'
      }
    },
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId,
        components: [
          {
            id: 'root',
            component: 'Column',
            children: ['question', 'choices', 'answer', 'actions']
          },
          { id: 'question', component: 'Text', text: question, variant: 'h3' },
          {
            id: 'choices',
            component: 'Row',
            children: choices.map((_, index) => 'choice-' + index)
          },
          ...choices.flatMap((choice, index) =>
            button('choice-' + index, choice, `关于“${question}”，我的回答是：${choice}`)
          ),
          {
            id: 'answer',
            component: 'TextField',
            label: '也可以自己说',
            value: { path: '/answer' }
          },
          { id: 'actions', component: 'Row', children: ['send', 'skip'] },
          ...button(
            'send',
            '告诉你',
            {
              call: 'formatString',
              args: { value: '关于“${/question}”，我的回答是：${/answer}' },
              returnType: 'string'
            },
            'primary'
          ),
          ...button(
            'skip',
            '先跳过',
            `这次先跳过“${question}”，不用追问，也不用把跳过当成我的长期偏好。`,
            'borderless'
          )
        ]
      }
    },
    { version: 'v0.9', updateDataModel: { surfaceId, path: '/', value: { question, answer: '' } } }
  ]
    .map((message) => JSON.stringify(message))
    .join('\n');
}
