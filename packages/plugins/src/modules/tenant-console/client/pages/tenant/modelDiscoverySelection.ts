export interface DiscoverableModel {
  id?: string;
  displayName?: string;
  ownedBy?: string;
}

const modelNameCollator = new Intl.Collator('en', {
  numeric: true,
  sensitivity: 'base'
});

export function discoverableModelID(model: DiscoverableModel) {
  return (model.id || model.displayName || '').trim();
}

export function filterDiscoveredModels<T extends DiscoverableModel>(models: T[], query: string) {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return models;
  return models.filter((model) =>
    [model.displayName, model.id, model.ownedBy]
      .filter(Boolean)
      .some((value) => value!.toLocaleLowerCase().includes(normalizedQuery))
  );
}

export function sortDiscoveredModels<T extends DiscoverableModel>(models: T[]) {
  return [...models].sort((left, right) => {
    const leftName = (left.displayName || left.id || '').trim();
    const rightName = (right.displayName || right.id || '').trim();
    const nameOrder = modelNameCollator.compare(leftName, rightName);
    if (nameOrder !== 0) return nameOrder;
    return modelNameCollator.compare(discoverableModelID(left), discoverableModelID(right));
  });
}

export function selectableDiscoveredModelIDs(
  models: DiscoverableModel[],
  alreadyAddedIDs: ReadonlySet<string>
) {
  return models.map(discoverableModelID).filter((id) => Boolean(id) && !alreadyAddedIDs.has(id));
}

export function toggleAllVisibleModels(
  selectedIDs: string[],
  visibleSelectableIDs: string[],
  checked: boolean
) {
  const visible = new Set(visibleSelectableIDs);
  if (!checked) return selectedIDs.filter((id) => !visible.has(id));
  return [...selectedIDs, ...visibleSelectableIDs.filter((id) => !selectedIDs.includes(id))];
}
