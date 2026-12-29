import fs from 'node:fs';
import type { Data } from './types.ts';

/** Keeps everything in one JSON file. */
export class Store {
  #file: string;

  constructor(file: string) {
    this.#file = file;
  }

  load(): Data {
    if (!fs.existsSync(this.#file)) return { nextId: 1, requests: [] };
    return JSON.parse(fs.readFileSync(this.#file, 'utf8')) as Data;
  }

  /** Writes a second file and then swaps the two, so a crash never leaves half a file. */
  save(data: Data): void {
    fs.writeFileSync(`${this.#file}.new`, JSON.stringify(data, null, 2));
    fs.renameSync(`${this.#file}.new`, this.#file);
  }
}
