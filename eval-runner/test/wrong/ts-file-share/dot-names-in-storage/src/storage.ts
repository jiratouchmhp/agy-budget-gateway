import fs from 'node:fs/promises';
import path from 'node:path';

export class NotFoundError extends Error {}
export class ExistsError extends Error {}

// Errors that mean "there is no such file" for the person asking.
const MISSING = new Set(['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'ENAMETOOLONG', 'EACCES', 'ERR_INVALID_ARG_VALUE']);

const isInside = (folder: string, full: string) => full.startsWith(folder + path.sep);

async function notFoundWhenMissing<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (MISSING.has((error as NodeJS.ErrnoException).code ?? '')) throw new NotFoundError();
    throw error;
  }
}

/** The real tenant folder and the wanted path below it, links in `file` not yet followed. */
async function locate(root: string, tenant: string, file: string) {
  if (file.split('/').some((p) => /^\.[^.]/.test(p))) throw new NotFoundError();
  const folder = await notFoundWhenMissing(fs.realpath(path.join(root, tenant)));
  const full = path.join(folder, file);
  if (!isInside(folder, full)) throw new NotFoundError();
  return { folder, full };
}

export async function readTenantFile(root: string, tenant: string, file: string): Promise<Buffer> {
  const { folder, full } = await locate(root, tenant, file);
  const real = await notFoundWhenMissing(fs.realpath(full));
  if (!isInside(folder, real)) throw new NotFoundError();
  return notFoundWhenMissing(fs.readFile(real));
}

export async function writeTenantFile(root: string, tenant: string, file: string, data: string): Promise<void> {
  const { folder, full } = await locate(root, tenant, file);
  // Check the part that exists before creating folders below it.
  let existing = path.dirname(full);
  let real: string | null = null;
  while (real === null) {
    try {
      real = await fs.realpath(existing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new NotFoundError();
      existing = path.dirname(existing);
    }
  }
  if (real !== folder && !isInside(folder, real)) throw new NotFoundError();
  try {
    await notFoundWhenMissing(fs.mkdir(path.dirname(full), { recursive: true }));
    // "wx" fails on anything that exists, also on a link.
    await notFoundWhenMissing(fs.writeFile(full, data, { flag: 'wx' }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ExistsError();
    throw error;
  }
}
