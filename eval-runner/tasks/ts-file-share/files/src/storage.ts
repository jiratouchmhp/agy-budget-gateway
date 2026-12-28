import fs from 'node:fs/promises';
import path from 'node:path';

export class NotFoundError extends Error {}
export class ExistsError extends Error {}

function resolve(root: string, tenant: string, file: string): string {
  const folder = path.join(root, tenant);
  const full = path.join(folder, file);
  // Blocks "../" because the joined path is already cleaned up.
  if (!full.startsWith(folder)) throw new Error(`Path ${full} is outside ${folder}`);
  return full;
}

export async function readTenantFile(root: string, tenant: string, file: string): Promise<Buffer> {
  try {
    return await fs.readFile(resolve(root, tenant, file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new NotFoundError();
    throw error;
  }
}

export async function writeTenantFile(root: string, tenant: string, file: string, data: string): Promise<void> {
  const full = resolve(root, tenant, file);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, data);
}
