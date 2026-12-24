import connectors, {
  type WebConnectorContribution
} from '@keeco/plugins/composition/bindings/web.connector';

export const webConnectors: readonly WebConnectorContribution[] = connectors;
type Account = NonNullable<WebConnectorContribution['account']>;
const accounts = new Map<string, Account>();
const names = new Map<string, Account>();
const directories = new Map<string, Account & { directory: NonNullable<Account['directory']> }>();
const ids = new Set(webConnectors.map((entry) => entry.provider));
if (ids.has('') || ids.size !== webConnectors.length)
  throw new Error('Invalid web connector provider');
for (const { provider, account } of webConnectors) {
  if (!account) continue;
  if (!account.packageKey || names.has(account.packageKey))
    throw new Error('Duplicate web account package: ' + account.packageKey);
  names.set(account.packageKey, account);
  accounts.set(provider, account);
  for (const alias of account.aliases ?? []) {
    if (!alias || ids.has(alias) || accounts.has(alias))
      throw new Error('Duplicate web account alias: ' + alias);
    accounts.set(alias, account);
  }
  if (account.directory) directories.set(provider, { ...account, directory: account.directory });
}
export const webAccountFor = (provider: string) => accounts.get(provider);
export const webAccountByPackage = (key: string) => names.get(key);
export const webDirectoryFor = (provider: string) => directories.get(provider);
