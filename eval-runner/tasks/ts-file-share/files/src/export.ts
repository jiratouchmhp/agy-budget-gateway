import { readTenantFile } from './storage.ts';

/** Joins the files that a tenant listed in its `.export.json`. Runs every night. */
export async function exportTenant(root: string, tenant: string): Promise<string> {
  const settings = JSON.parse((await readTenantFile(root, tenant, '.export.json')).toString());
  const parts: string[] = [];
  for (const file of settings.files as string[]) {
    parts.push((await readTenantFile(root, tenant, file)).toString());
  }
  return parts.join('\n');
}
