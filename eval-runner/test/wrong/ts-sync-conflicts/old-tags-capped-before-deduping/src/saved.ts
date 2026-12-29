import { addTags } from './tags.ts';
import type { OldState, SavedState } from './types.ts';

/** Reads a saved file of any version. The result shares nothing with it. */
export function load(saved?: SavedState | OldState): SavedState {
  if (!saved) return { version: 2, revision: 0, oldDevices: {}, notes: [] };
  const copy = structuredClone(saved);
  if ('version' in copy) return copy;
  return {
    version: 2,
    revision: copy.revision,
    oldDevices: copy.devices,
    notes: copy.notes.map((old) => ({
      id: old.id,
      revision: old.revision,
      // Old files can have one tag in two spellings.
      old: { ...old, tags: addTags([], old.tags.slice(0, 5)) },
      changes: [],
    })),
  };
}
