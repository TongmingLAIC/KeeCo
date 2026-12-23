import { expect, it } from 'vitest';
import { hasLinkeeTag } from './pluginProductTags';

it('recognizes the registered Linkee data product by namespace and package key', () => {
  const registered = { sourceNamespace: 'keeco-data', packageKey: 'keeco-data' };
  expect(hasLinkeeTag({ product: registered })).toBe(true);
  expect(hasLinkeeTag({ product: { ...registered, sourceNamespace: 'community' } })).toBe(false);
  expect(hasLinkeeTag({ product: { ...registered, packageKey: 'other' } })).toBe(false);
});
