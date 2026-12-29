import fs from 'node:fs';
import type { Data } from './types.ts';

/** Keeps everything in one JSON file. */
export class Store {
  #file: string;

  constructor(file: string) {
    this.#file = file;
  }

  load(): Data {
    if (!fs.existsSync(this.#file)) {
      return { nextId: 1, requests: [], nextStandInId: 1, standIns: [], budgetEvents: [] };
    }
    const data = JSON.parse(fs.readFileSync(this.#file, 'utf8')) as Data;
    // Files from before we had stand-ins. Approvers always decided themselves.
    data.standIns ??= [];
    data.nextStandInId ??= data.standIns.reduce((max, s) => Math.max(max, s.id ?? 0), 0) + 1;
    data.budgetEvents ??= [];
    for (const { decisions } of data.requests) {
      for (const decision of decisions) decision.for ??= decision.by;
    }
    return data;
  }

  /** Writes a second file and then swaps the two, so a crash never leaves half a file. */
  save(data: Data): void {
    fs.writeFileSync(`${this.#file}.new`, JSON.stringify(data, null, 2));
    fs.renameSync(`${this.#file}.new`, this.#file);
  }
}
