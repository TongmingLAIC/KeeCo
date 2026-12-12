export const MOBILE_UI_PRUNED: readonly {
  path: string;
  reason: string;
  namedByAdminStyles?: boolean;
}[];
export function pruneMobileUi(outDir: string): void;
