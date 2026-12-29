import { realTime } from './clock.ts';
import { applyChange, newNote } from './merge.ts';
import type { PulledNote, SavedNote, SavedState, Stamp, Sync } from './types.ts';

export interface SyncOptions {
  clock: () => number;
  saved?: SavedState;
}

/** Gives a note from an old file the time of its last change everywhere. */
function upgrade(note: SavedNote & { updatedAt?: number }): SavedNote {
  if (note.updatedAt === undefined) return note;
  const { updatedAt, ...rest } = note;
  const stamp: Stamp = { time: updatedAt, device: '', seq: 0 };
  return {
    ...rest,
    setBy: { title: stamp, body: stamp, pinned: stamp },
    tagStamps: note.tags.map((name) => ({ name, added: stamp })),
    ...(note.deleted ? { removed: stamp } : { edited: stamp }),
    latest: {},
  };
}

export function createSync({ clock, saved }: SyncOptions): Sync {
  const start: Partial<SavedState> = structuredClone(saved) ?? {};
  let revision = start.revision ?? 0;
  const devices = start.devices ?? {};
  const seen = new Map(Object.entries(start.seen ?? {}).map(([device, seqs]) => [device, new Set(seqs)]));
  const notes = new Map((start.notes ?? []).map((note) => [note.id, upgrade(note)]));

  return {
    push({ device, sentAt, changes }) {
      const now = clock();
      const known = seen.get(device) ?? new Set<number>();
      seen.set(device, known);
      const before = new Map<string, string>();
      for (const change of structuredClone(changes)) {
        if (change.seq <= (devices[device] ?? 0) || known.has(change.seq)) continue;
        known.add(change.seq);
        const old = notes.get(change.noteId);
        const note = old ?? newNote(change.noteId);
        if (!before.has(note.id)) before.set(note.id, old ? JSON.stringify(toPulled(old)) : '');
        notes.set(note.id, note);
        applyChange(note, change, device, realTime(change.madeAt, sentAt, now));
      }
      for (const [id, look] of before) {
        const note = notes.get(id)!;
        if (JSON.stringify(toPulled(note)) !== look) note.revision = revision += 1;
      }
      return { accepted: changes.map((change) => change.seq) };
    },

    pull(since) {
      const changed = [...notes.values()].filter((note) => note.revision > since);
      changed.sort((a, b) => a.revision - b.revision);
      return { notes: changed.map(toPulled), revision };
    },

    save() {
      const seqs = Object.fromEntries([...seen].map(([device, known]) => [device, [...known]]));
      return structuredClone({ revision, devices, seen: seqs, notes: [...notes.values()] });
    },
  };
}

function toPulled({ id, revision, deleted, title, body, pinned, tags }: SavedNote): PulledNote {
  return deleted ? { id, revision, deleted } : { id, revision, deleted, title, body, pinned, tags: [...tags] };
}
