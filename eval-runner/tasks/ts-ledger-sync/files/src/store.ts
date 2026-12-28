export interface StoredEntry {
  id: string;
  revision: number;
  amountMinor: number;
  currency: string;
}

/** The local copy. The real one is a database, so every call can fail. */
export interface EntryStore {
  getCheckpoint(): Promise<string | null>;
  setCheckpoint(updatedAt: string): Promise<void>;
  /** `null` when we do not have the entry. */
  getRevision(id: string): Promise<number | null>;
  save(entry: StoredEntry): Promise<void>;
  remove(id: string): Promise<void>;
}

export class MemoryStore implements EntryStore {
  readonly entries = new Map<string, StoredEntry>();
  checkpoint: string | null = null;

  async getCheckpoint(): Promise<string | null> {
    return this.checkpoint;
  }

  async setCheckpoint(updatedAt: string): Promise<void> {
    this.checkpoint = updatedAt;
  }

  async getRevision(id: string): Promise<number | null> {
    return this.entries.get(id)?.revision ?? null;
  }

  async save(entry: StoredEntry): Promise<void> {
    this.entries.set(entry.id, entry);
  }

  async remove(id: string): Promise<void> {
    this.entries.delete(id);
  }
}
