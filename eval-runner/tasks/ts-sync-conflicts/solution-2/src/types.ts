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

export interface SavedNote extends Fields {
  id: string;
  revision: number;
  deleted: boolean;
  tags: string[];
  /** When the note was last changed. */
  updatedAt: number;
}

/** Everything that has to survive a restart. */
export interface SavedState {
  revision: number;
  /** The highest `seq` that we got from each device. */
  devices: Record<string, number>;
  notes: SavedNote[];
  /** Present in files written with the full change log; absent in legacy files. */
  version?: 2;
  /** Highest `seq` already baked into `baseNotes` from a legacy file. */
  baseDevices?: Record<string, number>;
  /** Initial note snapshots loaded from a legacy file. */
  baseNotes?: SavedNote[];
  /** Deduplicated changes received after `baseNotes`, with first-upload corrected times. */
  changes?: Array<{
    device: string;
    seq: number;
    noteId: string;
    kind: Change['kind'];
    baseTime: number;
    after?: ChangeRef;
    targetSeq?: number;
    set?: Partial<Fields>;
    addTags?: string[];
    removeTags?: string[];
  }>;
}

export interface Sync {
  push(upload: Upload): PushResult;
  pull(since: number): PullResult;
  save(): SavedState;
}
