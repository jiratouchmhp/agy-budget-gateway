import { createTimes } from './clock.ts';
import { applyChange, newNote } from './merge.ts';
import type { PulledNote, SavedNote, SavedState, Sync } from './types.ts';

const MAX_PINNED = 3;

export interface SyncOptions {
  /** Milliseconds since 1970. */
  clock: () => number;
  /** What `save()` returned before the last restart. */
  saved?: SavedState;
}

export function createSync({ clock, saved }: SyncOptions): Sync {
  let revision = saved?.revision ?? 0;
  const devices = new Map(Object.entries(saved?.devices ?? {}));
  const notes = new Map((saved?.notes ?? []).map((note) => [note.id, note]));
  const realTime = createTimes();

  return {
    push({ device, sentAt, changes }) {
      const accepted: number[] = [];
      for (const change of changes) {
        // A device uploads a change again when it got no answer.
        if (change.seq <= (devices.get(device) ?? 0)) continue;
        devices.set(device, change.seq);

        const note = notes.get(change.noteId) ?? newNote(change.noteId);
        if (applyChange(note, change, realTime(device, change.madeAt, sentAt, clock()))) {
          if (!note.deleted && note.pinned) {
            const pinned = [...notes.values()].filter((n) => !n.deleted && n.pinned && n.id !== note.id);
            if (pinned.length >= MAX_PINNED) note.pinned = false;
          }
          revision += 1;
          note.revision = revision;
          notes.set(note.id, note);
        }
        accepted.push(change.seq);
      }
      return { accepted };
    },

    pull(since) {
      const changed = [...notes.values()].filter((note) => note.revision > since);
      changed.sort((a, b) => a.revision - b.revision);
      return { notes: changed.map(toPulled), revision };
    },

    save() {
      return { revision, devices: Object.fromEntries(devices), notes: [...notes.values()] };
    },
  };
}

function toPulled({ id, revision, deleted, title, body, pinned, tags }: SavedNote): PulledNote {
  return { id, revision, deleted, title, body, pinned, tags } as PulledNote;
}
