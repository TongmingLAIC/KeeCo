import { sessionPrimitiveTools } from '@keeco/contracts';
export const reservedIds: ReadonlySet<string> = new Set(
  Object.values(sessionPrimitiveTools).flat()
);
export interface SessionNamespace {
  owner: string;
  ids: readonly string[];
}
