import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import * as actions from './state/actions';
import * as derived from './state/derived';
import * as features from './state/features';
import * as items from './state/items';
import * as library from './state/library';
import { useLibrary } from './state/library';
import { usePrefs } from './state/prefs';
import { usePreview } from './state/previewMeshes';
import * as projectFile from './state/projectFile';
import * as regions from './state/regions';
import { useProjectStore } from './state/store';
import { useUi } from './state/ui';
import * as vault from './state/vault';
import { useVault } from './state/vault';
import * as vaultActions from './state/vaultActions';
import App from './ui/App';

if (import.meta.env.DEV) {
  // Handy in the dev console and for automated checks: window.__gtt.project().tools ...
  (window as unknown as Record<string, unknown>).__gtt = {
    store: useProjectStore,
    ui: useUi,
    preview: usePreview,
    library: useLibrary,
    vault: useVault,
    prefs: usePrefs,
    project: () => useProjectStore.getState().project,
    // the modules themselves, as the app uses them (a dynamic import in the console can get a
    // second copy of a module after a hot update, with stores of its own)
    api: { actions, derived, features, items, library, projectFile, regions, vault, vaultActions },
  };
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
