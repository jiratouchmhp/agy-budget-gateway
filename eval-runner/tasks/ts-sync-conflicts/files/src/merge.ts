import { addTags, removeTags } from './tags.ts';
import type { Change, SavedNote } from './types.ts';

const TRASH_MS = 30 * 24 * 60 * 60 * 1000;

export function newNote(id: string): SavedNote {
  return { id, revision: 0, deleted: false, title: '', body: '', pinned: false, tags: [], updatedAt: 0 };
}

/** Applies a change to a note. Returns false when we already have something newer. */
export function applyChange(note: SavedNote, change: Change, time: number): boolean {
  if (change.kind === 'undo') return false;
  if (time < note.updatedAt) return false;
  if (change.kind === 'edit' && note.deleted && time - note.updatedAt > TRASH_MS) return false;
  note.updatedAt = time;
  if (change.kind === 'delete') {
    // Devices must not get the text of a deleted note.
    Object.assign(note, { deleted: true, title: '', body: '', pinned: false, tags: [] });
    return true;
  }
  note.deleted = false;
  Object.assign(note, change.set);
  note.tags = removeTags(addTags(note.tags, change.addTags ?? []), change.removeTags ?? []);
  return true;
}
