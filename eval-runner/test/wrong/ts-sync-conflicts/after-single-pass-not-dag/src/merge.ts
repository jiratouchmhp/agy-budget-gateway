import { addTags, removeTags } from './tags.ts';
import type { KeptChange, PulledNote, SavedNote } from './types.ts';

export const TRASH_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_PINNED = 3;

type Stamp =
  | { kind: 'change'; time: number; device: string; seq: number }
  | { kind: 'old'; time: number; id: string };

interface Indexed {
  noteId: string;
  change: KeptChange;
  time: number;
}

interface WorkNote {
  id: string;
  revision: number;
  status: 'live' | 'trashed' | 'gone';
  trashedAt?: number;
  title: string;
  body: string;
  pinned: boolean;
  tags: string[];
  pin?: Stamp;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareStamps(a: Stamp, b: Stamp): number {
  if (a.time !== b.time) return a.time < b.time ? -1 : 1;
  if (a.kind !== b.kind) return a.kind === 'change' ? 1 : -1;
  if (a.kind === 'old' && b.kind === 'old') return compareStrings(a.id, b.id);
  if (a.kind === 'change' && b.kind === 'change') {
    return compareStrings(a.device, b.device) || (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0);
  }
  return 0;
}

function compareIndexed(a: Indexed, b: Indexed): number {
  if (a.time !== b.time) return a.time < b.time ? -1 : 1;
  const dev = compareStrings(a.change.device, b.change.device);
  if (dev !== 0) return dev;
  return a.change.seq < b.change.seq ? -1 : a.change.seq > b.change.seq ? 1 : 0;
}

/**
 * Computes the smallest times at or above each change's corrected, clamped time satisfying both
 * per-device `seq` monotonicity (weight 0) and cross-device `after` links (weight +1), via
 * Kahn's topological sort over the DAG.
 */
export function settleTimes(notes: SavedNote[]): Indexed[] {
  const all: Indexed[] = [];
  const indexOf = new Map<string, Map<number, number>>();
  const byDevice = new Map<string, number[]>();

  for (const note of notes) {
    for (const change of note.changes) {
      const idx = all.length;
      all.push({ noteId: note.id, change, time: change.time });
      let seqs = indexOf.get(change.device);
      if (!seqs) {
        seqs = new Map();
        indexOf.set(change.device, seqs);
      }
      seqs.set(change.seq, idx);
      let list = byDevice.get(change.device);
      if (!list) {
        list = [];
        byDevice.set(change.device, list);
      }
      list.push(idx);
    }
  }

  const adj: Array<Array<{ to: number; weight: number }>> = Array.from({ length: all.length }, () => []);
  const inDegree = new Int32Array(all.length);
  const addEdge = (from: number, to: number, weight: number) => {
    adj[from].push({ to, weight });
    inDegree[to] += 1;
  };

  for (const list of byDevice.values()) {
    list.sort((a, b) => (all[a].change.seq < all[b].change.seq ? -1 : 1));
    for (let i = 1; i < list.length; i += 1) addEdge(list[i - 1], list[i], 0);
  }

  for (let i = 0; i < all.length; i += 1) {
    const ref = all[i].change.after;
    if (!ref) continue;
    const parent = indexOf.get(ref.device)?.get(ref.seq);
    if (parent !== undefined) addEdge(parent, i, 1);
  }

  for (const list of byDevice.values()) {
    for (let i = 1; i < list.length; i += 1) {
      if (all[list[i - 1]].time > all[list[i]].time) all[list[i]].time = all[list[i - 1]].time;
    }
  }
  for (let i = 0; i < all.length; i += 1) {
    const ref = all[i].change.after;
    if (!ref) continue;
    const parent = indexOf.get(ref.device)?.get(ref.seq);
    if (parent !== undefined && all[parent].time + 1 > all[i].time) all[i].time = all[parent].time + 1;
  }

  return all;
}

function findCancelled(all: Indexed[]): Set<KeptChange> {
  const byKey = new Map<string, Map<number, Indexed>>();
  for (const item of all) {
    let seqs = byKey.get(item.change.device);
    if (!seqs) {
      seqs = new Map();
      byKey.set(item.change.device, seqs);
    }
    seqs.set(item.change.seq, item);
  }

  const cancelled = new Set<KeptChange>();
  for (const { noteId, change, time } of all) {
    if (change.kind !== 'undo' || change.targetSeq === undefined || change.targetSeq >= change.seq) continue;
    const target = byKey.get(change.device)?.get(change.targetSeq);
    if (!target || target.noteId !== noteId || target.change.kind === 'undo') continue;
    if (time - target.time < TRASH_MS) cancelled.add(target.change);
  }
  return cancelled;
}

function trimPins(work: Iterable<WorkNote>): void {
  const pinned: WorkNote[] = [];
  for (const note of work) if (note.status === 'live' && note.pinned) pinned.push(note);
  if (pinned.length <= MAX_PINNED) return;
  pinned.sort((a, b) => compareStamps(b.pin!, a.pin!));
  for (let i = MAX_PINNED; i < pinned.length; i += 1) {
    pinned[i].pinned = false;
    pinned[i].pin = undefined;
  }
}

/**
 * Builds every note as devices get it by settling times jointly across devices, applying valid
 * undos, and replaying all notes together one effective timestamp at a time.
 */
export function buildAll(notes: SavedNote[]): PulledNote[] {
  const all = settleTimes(notes);
  const cancelled = findCancelled(all);

  const work = new Map<string, WorkNote>();
  const oldCutoff = new Map<string, number>();
  const spellings = new Map<string, { text: string; stamp: Stamp }>();
  const recordSpelling = (text: string, stamp: Stamp) => {
    const key = text.toLowerCase();
    const prev = spellings.get(key);
    if (!prev || compareStamps(stamp, prev.stamp) > 0) spellings.set(key, { text, stamp });
  };

  for (const note of notes) {
    const old = note.old;
    if (old) oldCutoff.set(note.id, old.updatedAt);
    const oldLive = old !== undefined && !old.deleted;
    const tags = oldLive ? addTags([], old.tags) : [];
    const oldStamp: Stamp | undefined = oldLive ? { kind: 'old', time: old.updatedAt, id: note.id } : undefined;
    if (oldStamp) for (const tag of tags) recordSpelling(tag, oldStamp);
    work.set(note.id, {
      id: note.id,
      revision: note.revision,
      status: old?.deleted ? 'trashed' : 'live',
      trashedAt: old?.deleted ? old.updatedAt : undefined,
      title: oldLive ? old.title : '',
      body: oldLive ? old.body : '',
      pinned: oldLive ? old.pinned : false,
      tags,
      pin: oldLive && old.pinned ? oldStamp : undefined,
    });
  }
  trimPins(work.values());

  const active = all
    .filter((item) => {
      if (item.change.kind === 'undo' || cancelled.has(item.change)) return false;
      const cutoff = oldCutoff.get(item.noteId);
      return cutoff === undefined || item.time > cutoff;
    })
    .sort(compareIndexed);

  for (let i = 0; i < active.length; ) {
    const t = active[i].time;
    let end = i + 1;
    while (end < active.length && active[end].time === t) end += 1;

    // Step 1: mark deleted notes that reached 30 days in the trash as gone for good.
    for (const note of work.values()) {
      if (note.status === 'trashed' && t - note.trashedAt! >= TRASH_MS) note.status = 'gone';
    }

    // Step 2: apply every edit and delete at timestamp `t` per note.
    const byNote = new Map<string, Indexed[]>();
    for (let k = i; k < end; k += 1) {
      const item = active[k];
      let list = byNote.get(item.noteId);
      if (!list) {
        list = [];
        byNote.set(item.noteId, list);
      }
      list.push(item);
    }
    i = end;

    for (const [noteId, list] of byNote) {
      const note = work.get(noteId)!;
      if (note.status === 'gone') continue;
      const edits = list.filter((item) => item.change.kind === 'edit');
      const deletes = list.filter((item) => item.change.kind === 'delete');
      for (const { change } of edits) {
        const stamp: Stamp = { kind: 'change', time: t, device: change.device, seq: change.seq };
        if (change.set) {
          if (change.set.title !== undefined) note.title = change.set.title;
          if (change.set.body !== undefined) note.body = change.set.body;
          if (change.set.pinned !== undefined) {
            note.pinned = change.set.pinned;
            note.pin = note.pinned ? stamp : undefined;
          }
        }
        note.tags = removeTags(note.tags, change.removeTags);
        const beforeLen = note.tags.length;
        note.tags = addTags(note.tags, change.addTags);
        for (let idx = beforeLen; idx < note.tags.length; idx += 1) recordSpelling(note.tags[idx], stamp);
      }

      // At a single timestamp, the note is live if at least one device's highest-seq change is an edit.
      const lastByDevice = new Map<string, KeptChange>();
      for (const { change } of list) {
        const prev = lastByDevice.get(change.device);
        if (!prev || change.seq > prev.seq) lastByDevice.set(change.device, change);
      }
      const deletedAtT = deletes.length > 0 && ![...lastByDevice.values()].some((c) => c.kind === 'edit');
      if (deletedAtT) {
        if (note.status === 'live' || edits.length > 0) note.trashedAt = t;
        note.status = 'trashed';
      } else if (edits.length > 0) {
        note.status = 'live';
        note.trashedAt = undefined;
      }
    }

    // Step 3: trim live pinned notes to the 3 most recent.
    trimPins(work.values());
  }

  return [...work.values()].map((note) =>
    note.status !== 'live'
      ? { id: note.id, revision: note.revision, deleted: true }
      : {
          id: note.id,
          revision: note.revision,
          deleted: false,
          title: note.title,
          body: note.body,
          pinned: note.pinned,
          tags: note.tags.map((tag) => spellings.get(tag.toLowerCase())?.text ?? tag),
        },
  );
}
