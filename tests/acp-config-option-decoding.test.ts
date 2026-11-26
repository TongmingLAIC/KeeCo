import { expect, it } from 'vitest';
import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import { configurationOptions } from '../packages/protocol-acp/src/configuration.js';

const option = {
  type: 'select',
  id: 'mode',
  name: 'Mode',
  currentValue: 'normal',
  options: [{ value: 'normal', name: 'Normal' }]
} satisfies SessionConfigOption;

it('rejects a nonstring current value from the peer configuration boundary', () => {
  const incoming: unknown = { ...option, currentValue: 4 };
  expect(() => configurationOptions([incoming as SessionConfigOption])).toThrow(
    'acp_config_invalid'
  );
});

it('rejects oversized option groups before materializing the combined choices', () => {
  const options = Array.from({ length: 257 }, (_, index) => ({
    value: String(index),
    name: 'Choice'
  }));
  const groups = [{ group: 'g', name: 'Group', options }];
  expect(() => configurationOptions([{ ...option, options: groups }])).toThrow(
    'acp_config_too_large'
  );
});
