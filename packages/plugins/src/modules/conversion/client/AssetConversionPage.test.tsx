import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import AssetConversionPage from './AssetConversionPage';

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

function renderLegacy(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/asset-conversion" element={<AssetConversionPage />} />
        <Route path="/asset-conversion/create" element={<AssetConversionPage />} />
        <Route path="/" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('AssetConversionPage', () => {
  afterEach(() => {
    cleanup();
  });

  it('redirects the legacy landing to the purpose-only root route', () => {
    renderLegacy('/asset-conversion');
    expect(screen.getByTestId('location').textContent).toBe('/?purpose=conversion');
  });

  it('preserves only cid from a legacy target-kind URL', () => {
    renderLegacy('/asset-conversion/create?kind=plugin&cid=collaboration-9');
    expect(screen.getByTestId('location').textContent).toBe(
      '/?purpose=conversion&cid=collaboration-9'
    );
  });
});
