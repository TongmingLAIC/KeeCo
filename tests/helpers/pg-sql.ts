/** Engine statements name parameters with `?`; a raw pg client needs `$n`. */
export function numberedParameters(sql: string): string {
  let position = 0;
  return sql.replace(/\?/g, () => `$${++position}`);
}
