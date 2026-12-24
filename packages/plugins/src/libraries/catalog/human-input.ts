/** Trusted question tools declare their loop and Session role with their operation. */
export const sessionHumanInputTool = {
  id: 'session.question',
  sessionRole: 'humanInput',
  display: {
    provider: { zh: '交互', en: 'Interactions' },
    operation: { zh: '向你提问与确认', en: 'Ask a question' },
    summary: {
      zh: '在会话中提出问题，等待你的答复后继续任务。',
      en: 'Ask the user a question and wait for their answer.'
    }
  }
} as const;
