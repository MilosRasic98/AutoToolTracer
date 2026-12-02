/**
 * What the UI does with the tool vault and the open project: save a tool, update its entry, add
 * entries to the project as tools.
 */
import type { Feature, ToolItem } from '@/core/types';
import { addReadyTools, uid } from './actions';
import { attachedFeatures } from './featureGeometry';
import { registerPhoto, unregisterPhoto } from './imageCache';
import { getProject, projectToken, useProjectStore } from './store';
import { useUi } from './ui';
import {
  entryFromTool,
  featuresFromEntry,
  getVaultImage,
  patchVaultEntry,
  putVaultEntry,
  toolDiffersFromEntry,
  toolFromEntry,
  useVault,
  type VaultEntry,
} from './vault';
import type { VaultPicture } from './vaultImages';

/** How the picture of a tool is made (replaced in tests, where there is no canvas). */
export type PictureMaker = (tool: ToolItem) => Promise<VaultPicture | null>;

const defaultPictureMaker: PictureMaker = async (tool) => (await import('./vaultImages')).makeVaultPicture(tool);

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export type VaultLink =
  /** the tool is not linked to a vault entry (or its entry is gone) */
  | { state: 'none'; entry: null }
  /** linked, and the entry is up to date */
  | { state: 'saved'; entry: VaultEntry }
  /** linked, and the tool has changed since */
  | { state: 'changed'; entry: VaultEntry };

/**
 * Where a tool stands with respect to the vault. `features` are the project's features: what is
 * attached to the tool is saved with it, so a new or changed label makes the entry out of date.
 */
export function vaultLink(tool: ToolItem, entries: readonly VaultEntry[], features: readonly Feature[] = []): VaultLink {
  const entry = tool.vaultId ? entries.find((e) => e.id === tool.vaultId) : undefined;
  if (!entry) return { state: 'none', entry: null };
  return toolDiffersFromEntry(tool, entry, attachedFeatures(features, tool.id)) ? { state: 'changed', entry } : { state: 'saved', entry };
}

/**
 * Link a tool of the open project to a vault entry. The link is a fact, not an edit: it is no
 * undo step and no undo or redo may take it back (a tool that silently lost its link would be
 * saved again as a second entry).
 */
function linkTool(toolId: string, entryId: string, name: string): void {
  useProjectStore.getState().update(
    (p) => {
      const t = p.tools.find((x) => x.id === toolId);
      if (!t) return;
      t.vaultId = entryId;
      // only where the tool carries this name: an older snapshot may hold an earlier name
      if (t.name === name) t.vaultName = name;
    },
    { history: 'meta' },
  );
}

/**
 * Save a tool to the vault as a new entry and link the tool to it (`vaultId`). Resolves with the
 * entry id. Rejects when the browser storage refuses the write.
 *
 * Making the picture takes a moment. If another project has been opened by then, nothing is
 * saved and null is returned: the picture belongs to pixels that are gone, and the tool id may
 * exist in the other project too (copies of a project share their tool ids).
 */
export async function saveToolToVault(toolId: string, makePicture: PictureMaker = defaultPictureMaker): Promise<string | null> {
  const tool = getProject().tools.find((t) => t.id === toolId);
  if (!tool) return null;
  const stillOpen = projectToken();
  const features = attachedFeatures(getProject().features, toolId);
  const picture = await makePicture(tool).catch(() => null);
  if (!stillOpen()) return null;
  const entry = entryFromTool(tool, { id: uid(), now: Date.now(), image: picture?.info ?? null, thumb: picture?.thumb ?? '', features });
  await putVaultEntry(entry, picture?.blob ?? null);
  // the entry is in the vault either way; the link only goes to the project it came from
  if (stillOpen()) linkTool(toolId, entry.id, tool.name);
  return entry.id;
}

/**
 * Overwrite the vault entry a tool is linked to with the tool as it is now. Tags, notes and the
 * creation date are kept; "verified fit" is cleared when the shape, the depth or the tool's own
 * pocket settings changed (the print that verified it was of something else). Resolves with
 * whether the verified flag was cleared; null when there was nothing to update or another
 * project was opened meanwhile.
 */
export async function updateVaultEntryFromTool(toolId: string, makePicture: PictureMaker = defaultPictureMaker): Promise<{ clearedVerified: boolean } | null> {
  const tool = getProject().tools.find((t) => t.id === toolId);
  const previous = tool?.vaultId ? useVault.getState().entries.find((e) => e.id === tool.vaultId) : undefined;
  if (!tool || !previous) return null;
  const stillOpen = projectToken();
  const features = attachedFeatures(getProject().features, toolId);
  const picture = await makePicture(tool).catch(() => null);
  if (!stillOpen()) return null;
  const entry = entryFromTool(tool, {
    id: previous.id,
    now: Date.now(),
    // No new picture could be made (the photo is gone): keep the stored one and its registration.
    image: picture?.info ?? previous.image,
    thumb: picture?.thumb ?? previous.thumb,
    previous,
    features,
  });
  await putVaultEntry(entry, picture ? picture.blob : undefined);
  if (stillOpen()) linkTool(toolId, entry.id, tool.name);
  return { clearedVerified: previous.verified && !entry.verified };
}

export function setVaultVerified(entryId: string, verified: boolean): Promise<void> {
  return patchVaultEntry(entryId, { verified });
}

/**
 * Add vault entries to the open project as tools (one undo step), each with what was attached to
 * it when it was saved (its label spot ...). Each tool gets its own copy of the entry's picture,
 * registered under a fresh image id, so the project does not depend on the vault afterwards.
 * Resolves with the ids of the new tools.
 */
export async function addVaultEntriesToProject(entryIds: readonly string[]): Promise<string[]> {
  const entries = useVault.getState().entries.filter((e) => entryIds.includes(e.id));
  // keep the order the user picked them in
  entries.sort((a, b) => entryIds.indexOf(a.id) - entryIds.indexOf(b.id));
  // The pictures are read and decoded one by one. If the user opens another project meanwhile,
  // these tools belong to the project that is no longer open: nothing is added, and pictures
  // registered so far are taken out again.
  const stillOpen = projectToken();
  const defaults = getProject().defaults;
  const registered: string[] = [];
  const abandon = (): string[] => {
    for (const id of registered) unregisterPhoto(id);
    return [];
  };
  const tools: ToolItem[] = [];
  const features: Feature[] = [];
  for (const entry of entries) {
    let imageId: string | null = null;
    if (entry.image) {
      try {
        const blob = await getVaultImage(entry.id);
        if (!stillOpen()) return abandon();
        if (blob) {
          const id = `img-${uid()}`;
          await registerPhoto(id, blob);
          registered.push(id);
          imageId = id;
        }
      } catch {
        imageId = null; // the tool is still usable: it is drawn without its picture
      }
      if (!stillOpen()) return abandon();
    }
    const tool = toolFromEntry(entry, { id: uid(), imageId, defaults, newId: uid });
    tools.push(tool);
    features.push(...featuresFromEntry(entry, tool.id, uid));
  }
  if (tools.length === 0 || !stillOpen()) return abandon();
  const arranged = addReadyTools(tools, features);
  const n = tools.length;
  useUi.getState().toast(
    arranged
      ? `${n} ${n === 1 ? 'tool' : 'tools'} added from the vault and arranged on the bin.`
      : `${n} ${n === 1 ? 'tool is' : 'tools are'} waiting in the tray of the Workbench.`,
  );
  return tools.map((t) => t.id);
}

/** Run a vault operation for the UI: failures become an error toast instead of an exception. */
export async function vaultTry<T>(what: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    useUi.getState().toast(`${what}: ${errorText(e)}`, 'error');
    return null;
  }
}
