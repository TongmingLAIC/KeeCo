/** Application-owned repository protocol; generic Git operations consume this contract. */
export interface RepositoryHostingProtocol {
  readonly authorization: {
    readonly authorize: string;
    readonly token: string;
    readonly scope: string;
    readonly pkce: boolean;
    readonly summary: string;
  };
  readonly id: string;
  readonly title: string;
  readonly origin: string;
  readonly prefix: string;
  readonly web: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly readScopes: readonly string[];
  readonly ownerField: 'owner' | 'namespace';
  readonly tagCommit: 'object' | 'string';
  readonly linkPagination: boolean;
  readonly pullPath: string;
  readonly pagedPullFiles: boolean;
  readonly pullFileLimit: number;
}
