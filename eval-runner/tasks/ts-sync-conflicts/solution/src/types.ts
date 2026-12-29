/** The parts of a note that a change can set. */
export interface Fields {
  title: string;
  body: string;
  pinned: boolean;
}

export interface ChangeRef {
  device: string;
  seq: number;
}

export interface Change {
  /** Each device counts its changes: 1, 2, 3 and so on. */
  seq: number;
  noteId: string;
  kind: 'edit' | 'delete' | 'undo';
  /** What the clock of the device showed, in milliseconds since 1970. */
  madeAt: number;
  /** Another change that this device had already seen when making this one. */
  after?: ChangeRef;
  /** For `kind: 'undo'`, the `seq` of an earlier change from the same device to cancel. */
  targetSeq?: number;
  set?: Partial<Fields>;
  addTags?: string[];
  removeTags?: string[];
}

export interface Upload {
  device: string;
  /** What the clock of the device showed when it uploaded. */
  sentAt: number;
  changes: Change[];
}

export interface PushResult {
  /** The device takes these changes out of its queue. */
  accepted: number[];
}

/** A note as the devices get it. */
export type PulledNote =
  | ({ id: string; revision: number; deleted: false; tags: string[] } & Fields)
  | { id: string; revision: number; deleted: true };

export interface PullResult {
  notes: PulledNote[];
  /** The device sends this as `since` the next time. */
  revision: number;
}

/** A change as we keep it. */
export interface KeptChange extends Omit<Change, 'noteId' | 'madeAt'> {
  device: string;
  /** When it was made, by our clock. */
  time: number;
}

/** A note in a file from before we kept the changes. */
export interface OldNote extends Fields {
  id: string;
  revision: number;
  deleted: boolean;
  tags: string[];
  /** When the note was last changed. */
  updatedAt: number;
}

export interface OldState {
  revision: number;
  /** The highest `seq` of each device. */
  devices: Record<string, number>;
  notes: OldNote[];
}

export interface SavedNote {
  id: string;
  revision: number;
  /** What the note was in the old file, if it comes from one. */
  old?: OldNote;
  /** Everything that arrived since, in no special order. */
  changes: KeptChange[];
}

/** Everything that has to survive a restart. */
export interface SavedState {
  version: 2;
  revision: number;
  /** `devices` of the old file, if there was one. It never changes. */
  oldDevices: Record<string, number>;
  notes: SavedNote[];
}

export interface Sync {
  push(upload: Upload): PushResult;
  pull(since: number): PullResult;
  save(): SavedState;
}
