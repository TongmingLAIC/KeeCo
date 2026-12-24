export function isOfficeCatalog(name: string, args?: string): boolean {
  if (name !== 'office.use') return name === 'office.listthemes' || name === 'office.listtemplates';
  try {
    const operation = JSON.parse(args ?? '{}')?.operation;
    return operation === 'listthemes' || operation === 'listtemplates';
  } catch {
    return false;
  }
}
