import fs from 'node:fs';
import type { Data } from './types.ts';

/** Where the data is kept as JSON text. `read` returns null when there is nothing yet. */
export interface DataFile {
  read(): string | null;
  write(text: string): void;
}

export interface Store {
  /** The current data. Only for reading. */
  read(): Data;
  /**
   * Runs `change` on a copy of the data. When it returns, the copy is saved and becomes the current
   * data. When `change` or saving throws, everything stays as it was.
   */
  update<T>(change: (data: Data) => T): T;
}

export function openDataFile(path: string): DataFile {
  return {
    read: () => (fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : null),
    write(text) {
      fs.writeFileSync(`${path}.new`, text);
      fs.renameSync(`${path}.new`, path);
    },
  };
}

export function createStore(file: DataFile): Store {
  const text = file.read();
  const empty: Data = { lastId: 0, classes: [], bookings: [], waitlist: [], feeLots: [] };
  // Files from before the waiting list have no `waitlist` or `feeLots`.
  let current: Data = text ? { ...empty, ...JSON.parse(text) } : empty;
  return {
    read: () => current,
    update(change) {
      const copy = structuredClone(current);
      const result = change(copy);
      file.write(JSON.stringify(copy));
      current = copy;
      return result;
    },
  };
}
