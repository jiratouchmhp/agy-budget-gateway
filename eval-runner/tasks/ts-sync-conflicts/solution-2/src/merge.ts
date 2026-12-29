import { settleTimes } from './clock.ts';
import { applyTagChange, normalizeInitialTags, tagKey } from './tags.ts';
import type { SavedNote, SavedState } from './types.ts';

export const TRASH_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_PINNED = 3;

export type StoredChange = NonNullable<SavedState['changes']>[number];

export interface MergedNote {
  id: string;
  deleted: boolean;
  title: string;
  body: string;
  pinned: boolean;
  tags: string[];
  updatedAt: number;
}

type OrderKey =
  | { time: number; isChange: false; id: string }
  | { time: number; isChange: true; device: string; seq: number };

interface NoteState {
  id: string;
  deleted: boolean;
  deletedAt: number | null;
  goneForGood: boolean;
  title: string;
  body: string;
  pinned: boolean;
  pinOrder: OrderKey | null;
  tagKeys: string[];
  legacyUpdatedAt: number | null;
  updatedAt: number;
}

interface SpellingEntry {
  spelling: string;
  order: OrderKey;
}

interface TouchedInfo {
  hasEdit: boolean;
  hasDelete: boolean;
  lastKindByDevice: Map<string, 'edit' | 'delete'>;
}

export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareOrder(a: OrderKey, b: OrderKey): number {
  if (a.time !== b.time) return a.time < b.time ? -1 : 1;
  if (a.isChange !== b.isChange) return a.isChange ? 1 : -1;
  if (!a.isChange && !b.isChange) return compareStrings(a.id, b.id);
  if (a.isChange && b.isChange) {
    const byDevice = compareStrings(a.device, b.device);
    if (byDevice !== 0) return byDevice;
    return a.seq - b.seq;
  }
  return 0;
}

function recordTagSpelling(
  spellings: Map<string, SpellingEntry>,
  key: string,
  spelling: string,
  order: OrderKey,
): void {
  const prev = spellings.get(key);
  if (!prev || compareOrder(order, prev.order) > 0) {
    spellings.set(key, { spelling, order });
  }
}

function setDeleted(
  note: NoteState,
  deleted: boolean,
  deletedAt: number | null,
  deletedActive: Set<NoteState>,
  livePinned: Set<NoteState>,
): void {
  note.deleted = deleted;
  note.deletedAt = deletedAt;
  if (deleted) {
    deletedActive.add(note);
    livePinned.delete(note);
  } else {
    deletedActive.delete(note);
    if (note.pinned) livePinned.add(note);
  }
}

function setPinned(
  note: NoteState,
  pinned: boolean,
  pinOrder: OrderKey | null,
  livePinned: Set<NoteState>,
): void {
  note.pinned = pinned;
  note.pinOrder = pinOrder;
  if (pinned && !note.deleted) {
    livePinned.add(note);
  } else {
    livePinned.delete(note);
  }
}

function trimPinned(livePinned: Set<NoteState>): void {
  if (livePinned.size <= MAX_PINNED) return;
  const ordered = [...livePinned].sort((a, b) => compareOrder(b.pinOrder!, a.pinOrder!));
  for (let i = MAX_PINNED; i < ordered.length; i += 1) {
    setPinned(ordered[i], false, null, livePinned);
  }
}

function findCancelled(
  changes: readonly StoredChange[],
  effectiveTimes: readonly number[],
  indexByKey: ReadonlyMap<string, ReadonlyMap<number, number>>,
): Set<number> {
  const cancelled = new Set<number>();
  for (let i = 0; i < changes.length; i += 1) {
    const change = changes[i];
    if (change.kind !== 'undo' || change.targetSeq === undefined || change.targetSeq >= change.seq) {
      continue;
    }
    const targetIndex = indexByKey.get(change.device)?.get(change.targetSeq);
    if (targetIndex === undefined) continue;
    const target = changes[targetIndex];
    if (target.kind === 'undo' || target.noteId !== change.noteId) continue;
    if (effectiveTimes[i] - effectiveTimes[targetIndex] < TRASH_MS) {
      cancelled.add(targetIndex);
    }
  }
  return cancelled;
}

/** Normalizes a note loaded from a legacy saved file without altering its revision. */
export function normalizeBaseNote(note: SavedNote): SavedNote {
  if (note.deleted) {
    return {
      id: note.id,
      revision: note.revision,
      deleted: true,
      title: '',
      body: '',
      pinned: false,
      tags: [],
      updatedAt: note.updatedAt,
    };
  }
  return {
    id: note.id,
    revision: note.revision,
    deleted: false,
    title: note.title,
    body: note.body,
    pinned: note.pinned,
    tags: normalizeInitialTags(note.tags),
    updatedAt: note.updatedAt,
  };
}

/** Replays all stored changes from the legacy starting state into the merged notes. */
export function replayState(
  baseNotes: readonly SavedNote[],
  changes: readonly StoredChange[],
  indexByKey: ReadonlyMap<string, ReadonlyMap<number, number>>,
): Map<string, MergedNote> {
  const effectiveTimes = settleTimes(changes, indexByKey);
  const cancelled = findCancelled(changes, effectiveTimes, indexByKey);

  const notes = new Map<string, NoteState>();
  const deletedActive = new Set<NoteState>();
  const livePinned = new Set<NoteState>();
  const tagSpellings = new Map<string, SpellingEntry>();

  for (const base of baseNotes) {
    if (base.deleted) {
      const state: NoteState = {
        id: base.id,
        deleted: true,
        deletedAt: base.updatedAt,
        goneForGood: false,
        title: '',
        body: '',
        pinned: false,
        pinOrder: null,
        tagKeys: [],
        legacyUpdatedAt: base.updatedAt,
        updatedAt: base.updatedAt,
      };
      notes.set(base.id, state);
      deletedActive.add(state);
    } else {
      const surviving = normalizeInitialTags(base.tags);
      const order: OrderKey = { time: base.updatedAt, isChange: false, id: base.id };
      const tagKeys: string[] = [];
      for (const spelling of surviving) {
        const key = tagKey(spelling);
        tagKeys.push(key);
        recordTagSpelling(tagSpellings, key, spelling, order);
      }
      const state: NoteState = {
        id: base.id,
        deleted: false,
        deletedAt: null,
        goneForGood: false,
        title: base.title,
        body: base.body,
        pinned: base.pinned,
        pinOrder: base.pinned ? order : null,
        tagKeys,
        legacyUpdatedAt: base.updatedAt,
        updatedAt: base.updatedAt,
      };
      notes.set(base.id, state);
      if (base.pinned) livePinned.add(state);
    }
  }

  trimPinned(livePinned);

  // Every note exists from its first change on, even if every edit/delete on it was undone.
  for (let i = 0; i < changes.length; i += 1) {
    const change = changes[i];
    if (!notes.has(change.noteId)) {
      notes.set(change.noteId, {
        id: change.noteId,
        deleted: false,
        deletedAt: null,
        goneForGood: false,
        title: '',
        body: '',
        pinned: false,
        pinOrder: null,
        tagKeys: [],
        legacyUpdatedAt: null,
        updatedAt: 0,
      });
    }
  }

  const active: number[] = [];
  for (let i = 0; i < changes.length; i += 1) {
    if (cancelled.has(i)) continue;
    const change = changes[i];
    if (change.kind === 'undo') continue;
    const note = notes.get(change.noteId)!;
    if (note.legacyUpdatedAt !== null && effectiveTimes[i] <= note.legacyUpdatedAt) continue;
    active.push(i);
  }

  active.sort((a, b) => {
    const timeA = effectiveTimes[a];
    const timeB = effectiveTimes[b];
    if (timeA !== timeB) return timeA < timeB ? -1 : 1;
    const byDevice = compareStrings(changes[a].device, changes[b].device);
    if (byDevice !== 0) return byDevice;
    return changes[a].seq - changes[b].seq;
  });

  let idx = 0;
  while (idx < active.length) {
    const time = effectiveTimes[active[idx]];
    let end = idx + 1;
    while (end < active.length && effectiveTimes[active[end]] === time) end += 1;

    for (const note of deletedActive) {
      if (time - note.deletedAt! >= TRASH_MS) {
        note.goneForGood = true;
        deletedActive.delete(note);
      }
    }

    const touched = new Map<NoteState, TouchedInfo>();
    for (let k = idx; k < end; k += 1) {
      const change = changes[active[k]];
      if (change.kind === 'undo') continue;
      const note = notes.get(change.noteId)!;
      if (note.goneForGood) continue;

      let info = touched.get(note);
      if (!info) {
        info = { hasEdit: false, hasDelete: false, lastKindByDevice: new Map() };
        touched.set(note, info);
      }
      if (change.kind === 'edit') info.hasEdit = true;
      else info.hasDelete = true;
      info.lastKindByDevice.set(change.device, change.kind);

      note.updatedAt = time;
      if (change.kind === 'delete') {
        if (!note.deleted) setDeleted(note, true, time, deletedActive, livePinned);
        continue;
      }

      if (note.deleted) setDeleted(note, false, null, deletedActive, livePinned);
      const order: OrderKey = { time, isChange: true, device: change.device, seq: change.seq };
      if (change.set?.title !== undefined) note.title = change.set.title;
      if (change.set?.body !== undefined) note.body = change.set.body;
      if (change.set?.pinned !== undefined) {
        setPinned(note, change.set.pinned, change.set.pinned ? order : null, livePinned);
      }
      if ((change.removeTags && change.removeTags.length > 0) || (change.addTags && change.addTags.length > 0)) {
        const { keys, actuallyAdded } = applyTagChange(note.tagKeys, change.removeTags, change.addTags);
        note.tagKeys = keys;
        for (const added of actuallyAdded) {
          recordTagSpelling(tagSpellings, added.key, added.spelling, order);
        }
      }
    }

    for (const [note, info] of touched) {
      if (!info.hasEdit || !info.hasDelete) continue;
      let anyDeviceEndsWithEdit = false;
      for (const kind of info.lastKindByDevice.values()) {
        if (kind === 'edit') {
          anyDeviceEndsWithEdit = true;
          break;
        }
      }
      if (anyDeviceEndsWithEdit && note.deleted) {
        setDeleted(note, false, null, deletedActive, livePinned);
      }
    }

    trimPinned(livePinned);
    idx = end;
  }

  const merged = new Map<string, MergedNote>();
  for (const [id, note] of notes) {
    merged.set(id, {
      id,
      deleted: note.deleted,
      title: note.title,
      body: note.body,
      pinned: note.pinned,
      tags: note.tagKeys.map((key) => tagSpellings.get(key)!.spelling),
      updatedAt: note.updatedAt,
    });
  }
  return merged;
}
