import { expect, it } from 'vitest';
import { isLinkeeDataPlugin } from './pluginProductTags';

it('recognizes the registered Linkee data product by namespace and package key', () => {
  const registered = { sourceNamespace: 'keeco-data', packageKey: 'keeco-data' };
  expect(isLinkeeDataPlugin({ product: registered })).toBe(true);
  expect(isLinkeeDataPlugin({ product: { ...registered, sourceNamespace: 'community' } })).toBe(
    false
  );
  expect(isLinkeeDataPlugin({ product: { ...registered, packageKey: 'other' } })).toBe(false);
});
