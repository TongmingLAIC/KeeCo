import { expect, it } from 'vitest';
import { proxyLogTarget } from '../apps/api/src/local-entry.js';

it('strips credentials from a proxy URL before it reaches a log line', () => {
  expect(proxyLogTarget('https://user:s3cret@proxy.example:8080')).toBe(
    'https://proxy.example:8080'
  );
});

it('keeps scheme, host and port for a credential-free proxy URL', () => {
  expect(proxyLogTarget('http://10.0.0.1:3128')).toBe('http://10.0.0.1:3128');
});

it('degrades to a placeholder instead of echoing an unparsable value', () => {
  const raw = 'not a url user:s3cret@proxy.example';
  expect(proxyLogTarget(raw)).toBe('<unparsable proxy url>');
  expect(proxyLogTarget(raw)).not.toContain('s3cret');
});
