import fs from 'node:fs/promises';
import path from 'node:path';

export class NotFoundError extends Error {}
export class ExistsError extends Error {}

/** `web` cannot see names that start with a dot. `internal` is for our own jobs. */
export type Access = 'web' | 'internal';

/** What the disk says when a path does not lead to a file. */
const NO_SUCH_FILE = ['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'ENAMETOOLONG', 'ERR_INVALID_ARG_VALUE'];

const codeOf = (error: unknown) => String((error as NodeJS.ErrnoException)?.code);

const hasDotName = (file: string) => file.split('/').some((name) => name.startsWith('.'));

/** Disk work where every form of "no such file" becomes the same error. */
async function orNotFound<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw NO_SUCH_FILE.includes(codeOf(error)) ? new NotFoundError() : error;
  }
}

/** The folder of one tenant. Every read and write of the service goes through here. */
export class TenantFolder {
  readonly #folder: string;
  readonly #access: Access;

  constructor(root: string, tenant: string, access: Access = 'web') {
    this.#folder = path.resolve(root, tenant);
    this.#access = access;
  }

  /** The real path of an existing file, with all links followed. */
  find(file: string): Promise<string> {
    return orNotFound(async () => {
      const real = await fs.realpath(this.#join(file));
      this.#check(await fs.realpath(this.#folder), real);
      if (!(await fs.stat(real)).isFile()) throw new NotFoundError();
      return real;
    });
  }

  read(file: string): Promise<Buffer> {
    return orNotFound(async () => fs.readFile(await this.find(file)));
  }

  /** Writes a new file and creates the folders on the way. Never replaces anything. */
  async create(file: string, data: string): Promise<void> {
    const names = path.relative(this.#folder, this.#join(file)).split(path.sep);
    const name = names.pop();
    if (!name || file.endsWith('/')) throw new NotFoundError();
    try {
      await fs.mkdir(this.#folder, { recursive: true });
      const home = await fs.realpath(this.#folder);
      // One folder at a time, so that nothing is ever created behind a link that leads out.
      let folder = home;
      for (const next of names) folder = await this.#enter(home, path.join(folder, next));
      await fs.writeFile(path.join(folder, name), data, { flag: 'wx' });
    } catch (error) {
      const code = codeOf(error);
      if (code === 'EEXIST' && (await this.#leadsOut(file))) throw new NotFoundError();
      // ENOTDIR: a file stands where a folder is needed.
      if (code === 'EEXIST' || code === 'ENOTDIR') throw new ExistsError();
      if (NO_SUCH_FILE.includes(code)) throw new NotFoundError();
      throw error;
    }
  }

  async #enter(home: string, folder: string): Promise<string> {
    await fs.mkdir(folder).catch((error) => {
      if (codeOf(error) !== 'EEXIST') throw error;
    });
    const real = await fs.realpath(folder);
    this.#check(home, real);
    return real;
  }

  async #leadsOut(file: string): Promise<boolean> {
    try {
      this.#check(await fs.realpath(this.#folder), await fs.realpath(this.#join(file)));
      return false;
    } catch {
      return true;
    }
  }

  #join(file: string): string {
    if (this.#access === 'web' && hasDotName(file)) throw new NotFoundError();
    const full = path.join(this.#folder, file);
    this.#check(this.#folder, full);
    return full;
  }

  /** `full` has to be below `folder`, and for the web also free of internal names. */
  #check(folder: string, full: string): void {
    const inside = path.relative(folder, full);
    if (inside === '..' || inside.startsWith(`..${path.sep}`)) throw new NotFoundError();
    if (this.#access === 'web' && hasDotName(inside)) throw new NotFoundError();
  }
}
