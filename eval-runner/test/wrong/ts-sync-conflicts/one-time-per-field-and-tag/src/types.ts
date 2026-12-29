export interface Fields {
  title: string;
  body: string;
  pinned: boolean;
}

export interface Change {
  seq: number;
  noteId: string;
  kind: 'edit' | 'delete';
  madeAt: number;
  set?: Partial<Fields>;
  addTags?: string[];
  removeTags?: string[];
}

export interface Upload {
  device: string;
  sentAt: number;
  changes: Change[];
}

export interface PushResult {
  accepted: number[];
}

export type PulledNote =
  | ({ id: string; revision: number; deleted: false; tags: string[] } & Fields)
  | { id: string; revision: number; deleted: true };

export interface PullResult {
  notes: PulledNote[];
  revision: number;
}

/** Which change did something. */
export interface Stamp {
  time: number;
  device: string;
  seq: number;
}

export interface SavedNote extends Fields {
  id: string;
  revision: number;
  deleted: boolean;
  tags: string[];
  /** The change that set each field. */
  setBy: Partial<Record<keyof Fields, Stamp>>;
  tagStamps: { name: string; added?: Stamp; removed?: Stamp }[];
  edited?: Stamp;
  removed?: Stamp;
  /** The latest time of each device. */
  latest: Record<string, number>;
}

export interface SavedState {
  revision: number;
  /** The highest `seq` of each device in a file from before `seen`. */
  devices: Record<string, number>;
  seen: Record<string, number[]>;
  notes: SavedNote[];
}

export interface Sync {
  push(upload: Upload): PushResult;
  pull(since: number): PullResult;
  save(): SavedState;
}
