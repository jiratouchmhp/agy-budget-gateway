import { correctTime } from './clock.ts';
import { compareStrings, normalizeBaseNote, replayState } from './merge.ts';
import type { MergedNote, StoredChange } from './merge.ts';
import type { Change, Fields, PulledNote, SavedNote, SavedState, Sync } from './types.ts';

export interface SyncOptions {
  /** Milliseconds since 1970. */
  clock: () => number;
  /** What `save()` returned before the last restart. */
  saved?: SavedState;
}

export function createSync({ clock, saved }: SyncOptions): Sync {
  const baseDevices = new Map<string, number>();
  const baseNotes: SavedNote[] = [];
  const changes: StoredChange[] = [];
  const indexByKey = new Map<string, Map<number, number>>();
  const highestDeviceSeq = new Map<string, number>();
  const noteRevisions = new Map<string, number>();
  let revision = saved?.revision ?? 0;

  if (saved) {
    for (const note of saved.notes) {
      noteRevisions.set(note.id, note.revision);
      if (note.revision > revision) revision = note.revision;
    }

    const legacyDevices = saved.version === 2 ? (saved.baseDevices ?? {}) : saved.devices;
    for (const [device, seq] of Object.entries(legacyDevices)) {
      baseDevices.set(device, seq);
      highestDeviceSeq.set(device, seq);
    }

    const rawBaseNotes = saved.version === 2 ? (saved.baseNotes ?? []) : saved.notes;
    const dedupedBase = new Map<string, SavedNote>();
    for (const note of rawBaseNotes) {
      dedupedBase.set(note.id, normalizeBaseNote(note));
    }
    baseNotes.push(...dedupedBase.values());

    if (saved.version === 2 && saved.changes) {
      for (const raw of saved.changes) {
        if (isKnown(raw.device, raw.seq, baseDevices, indexByKey)) continue;
        recordChange(
          buildStoredChange(raw.device, raw, raw.baseTime),
          changes,
          indexByKey,
          highestDeviceSeq,
        );
      }
    }
  }

  let merged = replayState(baseNotes, changes, indexByKey);
  const pulledById = new Map<string, PulledNote>();
  for (const [id, note] of merged) {
    const rev = noteRevisions.get(id) ?? 0;
    noteRevisions.set(id, rev);
    pulledById.set(id, toPulled(note, rev));
  }

  return {
    push({ device, sentAt, changes: incoming }) {
      if (incoming.length === 0) return { accepted: [] };
      const now = clock();
      const accepted: number[] = [];
      let added = false;

      for (const change of incoming) {
        accepted.push(change.seq);
        if (isKnown(device, change.seq, baseDevices, indexByKey)) continue;
        const stored = buildStoredChange(device, change, correctTime(change.madeAt, sentAt, now));
        recordChange(stored, changes, indexByKey, highestDeviceSeq);
        added = true;
      }

      if (added) {
        merged = replayState(baseNotes, changes, indexByKey);
        const changedIds: string[] = [];
        const nextPulledById = new Map<string, PulledNote>();

        for (const [id, note] of merged) {
          const prev = pulledById.get(id);
          const candidate = toPulled(note, prev?.revision ?? 0);
          if (!samePulled(prev, candidate)) {
            changedIds.push(id);
          }
          nextPulledById.set(id, candidate);
        }

        changedIds.sort(compareStrings);
        for (const id of changedIds) {
          revision += 1;
          noteRevisions.set(id, revision);
          const updated = nextPulledById.get(id)!;
          updated.revision = revision;
          pulledById.set(id, updated);
        }
      }

      return { accepted };
    },

    pull(since) {
      const changed: PulledNote[] = [];
      for (const note of pulledById.values()) {
        if (note.revision > since) changed.push(clonePulled(note));
      }
      changed.sort((a, b) => a.revision - b.revision);
      return { notes: changed, revision };
    },

    save() {
      const savedNotes: SavedNote[] = [];
      for (const [id, note] of merged) {
        const rev = noteRevisions.get(id) ?? 0;
        if (note.deleted) {
          savedNotes.push({
            id,
            revision: rev,
            deleted: true,
            title: '',
            body: '',
            pinned: false,
            tags: [],
            updatedAt: note.updatedAt,
          });
        } else {
          savedNotes.push({
            id,
            revision: rev,
            deleted: false,
            title: note.title,
            body: note.body,
            pinned: note.pinned,
            tags: [...note.tags],
            updatedAt: note.updatedAt,
          });
        }
      }
      savedNotes.sort((a, b) => a.revision - b.revision);

      return {
        version: 2,
        revision,
        devices: Object.fromEntries(highestDeviceSeq),
        notes: savedNotes,
        baseDevices: Object.fromEntries(baseDevices),
        baseNotes: baseNotes.map(cloneSavedNote),
        changes: changes.map((change) => buildStoredChange(change.device, change, change.baseTime)),
      };
    },
  };
}

function isKnown(
  device: string,
  seq: number,
  baseDevices: ReadonlyMap<string, number>,
  indexByKey: ReadonlyMap<string, ReadonlyMap<number, number>>,
): boolean {
  if (seq <= (baseDevices.get(device) ?? 0)) return true;
  return indexByKey.get(device)?.has(seq) ?? false;
}

function recordChange(
  stored: StoredChange,
  changes: StoredChange[],
  indexByKey: Map<string, Map<number, number>>,
  highestDeviceSeq: Map<string, number>,
): void {
  const index = changes.length;
  changes.push(stored);
  let deviceMap = indexByKey.get(stored.device);
  if (!deviceMap) {
    deviceMap = new Map();
    indexByKey.set(stored.device, deviceMap);
  }
  deviceMap.set(stored.seq, index);
  const prevMax = highestDeviceSeq.get(stored.device);
  if (prevMax === undefined || stored.seq > prevMax) {
    highestDeviceSeq.set(stored.device, stored.seq);
  }
}

function cloneSet(set: Partial<Fields> | undefined): Partial<Fields> | undefined {
  if (!set) return undefined;
  const copy: Partial<Fields> = {};
  if (set.title !== undefined) copy.title = set.title;
  if (set.body !== undefined) copy.body = set.body;
  if (set.pinned !== undefined) copy.pinned = set.pinned;
  return Object.keys(copy).length > 0 ? copy : undefined;
}

function buildStoredChange(
  device: string,
  change: Omit<Change, 'madeAt'>,
  baseTime: number,
): StoredChange {
  const stored: StoredChange = {
    device,
    seq: change.seq,
    noteId: change.noteId,
    kind: change.kind,
    baseTime,
  };
  if (change.after) {
    stored.after = { device: change.after.device, seq: change.after.seq };
  }
  if (change.kind === 'undo' && change.targetSeq !== undefined) {
    stored.targetSeq = change.targetSeq;
  }
  if (change.kind === 'edit') {
    const set = cloneSet(change.set);
    if (set) stored.set = set;
    if (change.addTags && change.addTags.length > 0) stored.addTags = [...change.addTags];
    if (change.removeTags && change.removeTags.length > 0) stored.removeTags = [...change.removeTags];
  }
  return stored;
}

function cloneSavedNote(note: SavedNote): SavedNote {
  return {
    id: note.id,
    revision: note.revision,
    deleted: note.deleted,
    title: note.title,
    body: note.body,
    pinned: note.pinned,
    tags: [...note.tags],
    updatedAt: note.updatedAt,
  };
}

function toPulled(note: MergedNote, revision: number): PulledNote {
  if (note.deleted) {
    return { id: note.id, revision, deleted: true };
  }
  return {
    id: note.id,
    revision,
    deleted: false,
    title: note.title,
    body: note.body,
    pinned: note.pinned,
    tags: [...note.tags],
  };
}

function clonePulled(note: PulledNote): PulledNote {
  if (note.deleted) {
    return { id: note.id, revision: note.revision, deleted: true };
  }
  return {
    id: note.id,
    revision: note.revision,
    deleted: false,
    title: note.title,
    body: note.body,
    pinned: note.pinned,
    tags: [...note.tags],
  };
}

function samePulled(a: PulledNote | undefined, b: PulledNote): boolean {
  if (!a || a.deleted !== b.deleted) return false;
  if (a.deleted && b.deleted) return true;
  if (a.deleted || b.deleted) return false;
  if (a.title !== b.title || a.body !== b.body || a.pinned !== b.pinned) return false;
  if (a.tags.length !== b.tags.length) return false;
  for (let i = 0; i < a.tags.length; i += 1) {
    if (a.tags[i] !== b.tags[i]) return false;
  }
  return true;
}
