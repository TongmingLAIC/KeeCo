import type { Context } from '@keeco/cordis';
import { codeSource } from './codeSource';

export default function register(ctx: Context) {
  ctx.slots.register(
    {
      name: 'session.call',
      id: 'android-sms.code-copy',
      matches: ({ tool, status, expanded }) =>
        !!expanded && status === 'succeeded' && !!codeSource(tool)
    },
    async () => {
      const { DeviceCodeCopy } = await import('./DeviceCodeCopy');
      return ({ tool, result }) => <DeviceCodeCopy tool={tool} result={result} />;
    }
  );
}
