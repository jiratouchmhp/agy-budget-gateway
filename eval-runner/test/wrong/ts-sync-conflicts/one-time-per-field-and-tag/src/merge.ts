import type { Change, Fields, SavedNote, Stamp } from './types.ts';

function isLater(a: Stamp, b: Stamp | undefined): boolean {
  if (!b) return true;
  if (a.time !== b.time) return a.time > b.time;
  return a.device === b.device ? a.seq > b.seq : a.device > b.device;
}

export function newNote(id: string): SavedNote {
  return {
    id, revision: 0, deleted: false, title: '', body: '', pinned: false, tags: [], setBy: {}, tagStamps: [], latest: {},
  };
}

/** Works a change into the note at once. */
export function applyChange(note: SavedNote, change: Change, device: string, corrected: number): void {
  const time = Math.max(corrected, note.latest[device] ?? corrected);
  note.latest[device] = time;
  const stamp = { time, device, seq: change.seq };
  if (change.kind === 'delete') {
    if (isLater(stamp, note.removed)) note.removed = stamp;
  } else {
    if (isLater(stamp, note.edited)) note.edited = stamp;
    for (const key of Object.keys(change.set ?? {}) as (keyof Fields)[]) {
      if (!isLater(stamp, note.setBy[key])) continue;
      note.setBy[key] = stamp;
      Object.assign(note, { [key]: change.set![key] });
    }
    for (const name of change.removeTags ?? []) {
      const tag = findTag(note, name);
      if (isLater(stamp, tag.removed)) tag.removed = stamp;
    }
    for (const name of change.addTags ?? []) {
      const tag = findTag(note, name);
      // A tag that is there keeps its place, unless this change added it earlier.
      const isThere = tag.added && !(tag.removed && isLater(tag.removed, tag.added));
      if (isThere ? isLater(tag.added!, stamp) && !isLater(tag.removed ?? stamp, stamp) : isLater(stamp, tag.added)) {
        Object.assign(tag, { name, added: stamp });
      }
    }
  }
  note.deleted = note.removed !== undefined && !(note.edited && winsOver(note.edited, note.removed));
  note.tags = note.tagStamps
    .filter((tag) => tag.added && !(tag.removed && isLater(tag.removed, tag.added)))
    .sort((a, b) => (isLater(a.added!, b.added) ? 1 : isLater(b.added!, a.added) ? -1 : 0))
    .map((tag) => tag.name);
}

const winsOver = (edit: Stamp, del: Stamp) =>
  (edit.time === del.time && edit.device !== del.device) || isLater(edit, del);

function findTag(note: SavedNote, name: string) {
  let tag = note.tagStamps.find((t) => t.name.toLowerCase() === name.toLowerCase());
  if (!tag) {
    tag = { name };
    note.tagStamps.push(tag);
  }
  return tag;
}
