import { describe, expect, it } from 'vitest';
import { cleanBody } from '../packages/plugins/src/modules/websearch/service/src/security.js';

describe('cleanBody HTML folding', () => {
  it('keeps text after a skipped tag when case folding lengthens earlier characters', () => {
    const html = `${'İ'.repeat(30)}<script>alert(1)</script>hello <b>world</b>`;
    const body = cleanBody(html, 'text/html').body;
    expect(body).toContain('hello');
    expect(body).toContain('world');
    expect(body).not.toContain('alert');
  });

  it('still removes an ordinary script', () => {
    const body = cleanBody('<script>alert(1)</script>hello', 'text/html').body;
    expect(body).toContain('hello');
    expect(body).not.toContain('alert');
  });
});
