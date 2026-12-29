import { realTime } from './clock.ts';
import { buildAll } from './merge.ts';
import { load } from './saved.ts';
import type { OldState, PulledNote, SavedState, Sync } from './types.ts';

export interface SyncOptions {
  /** Milliseconds since 1970. */
  clock: () => number;
  /** What `save()` returned before the last restart, also from an earlier version. */
  saved?: SavedState | OldState;
}

function sameLook(a: PulledNote | undefined, b: PulledNote): boolean {
  if (!a || a.deleted !== b.deleted) return false;
  if (a.deleted || b.deleted) return true;
  return (
    a.title === b.title &&
    a.body === b.body &&
    a.pinned === b.pinned &&
    a.tags.length === b.tags.length &&
    a.tags.every((tag, i) => tag === b.tags[i])
  );
}

export function createSync({ clock, saved }: SyncOptions): Sync {
  const state = load(saved);
  const notes = new Map(state.notes.map((note) => [note.id, note]));

  /** The highest `seq` would not do, because uploads overtake each other. */
  const isKnown = (device: string, seq: number) =>
    (Object.hasOwn(state.oldDevices, device) && seq <= state.oldDevices[device]) ||
    [...notes.values()].some((note) => note.changes.some((c) => c.device === device && c.seq === seq));

  return {
    push({ device, sentAt, changes }) {
      const now = clock();
      const before = new Map(buildAll([...notes.values()]).map((note) => [note.id, note]));
      let added = false;
      for (const change of changes) {
        if (isKnown(device, change.seq)) continue;
        added = true;
        let note = notes.get(change.noteId);
        if (!note) {
          note = { id: change.noteId, revision: 0, changes: [] };
          notes.set(note.id, note);
        }
        const { noteId: _, madeAt, ...rest } = structuredClone(change);
        const time = realTime(madeAt, sentAt, now);
        const TRASH = 30 * 24 * 60 * 60 * 1000;
        if (rest.kind === 'edit' && note.changes.some((c) => c.kind === 'delete' && time - c.time >= TRASH)) continue;
        note.changes.push({ ...rest, device, time });
      }
      if (added) {
        for (const after of buildAll([...notes.values()])) {
          if (sameLook(before.get(after.id), after)) continue;
          state.revision += 1;
          notes.get(after.id)!.revision = state.revision;
        }
      }
      return { accepted: changes.map((change) => change.seq) };
    },

    pull(since) {
      const changed = buildAll([...notes.values()]).filter((note) => note.revision > since);
      changed.sort((a, b) => a.revision - b.revision);
      return { notes: changed, revision: state.revision };
    },

    save() {
      return structuredClone({ ...state, notes: [...notes.values()] });
    },
  };
}
