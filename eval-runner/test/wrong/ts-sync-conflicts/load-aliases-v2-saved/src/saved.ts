import { addTags } from './tags.ts';
import type { OldState, SavedState } from './types.ts';

/** Reads a saved file of any version. The result shares nothing with it. */
export function load(saved?: SavedState | OldState): SavedState {
  if (!saved) return { version: 2, revision: 0, oldDevices: {}, notes: [] };
  if ('version' in saved) return saved;
  const copy = structuredClone(saved);
  return {
    version: 2,
    revision: copy.revision,
    oldDevices: copy.devices,
    notes: copy.notes.map((old) => ({
      id: old.id,
      revision: old.revision,
      // Old files can have one tag in two spellings.
      old: { ...old, tags: addTags([], old.tags) },
      changes: [],
    })),
  };
}
