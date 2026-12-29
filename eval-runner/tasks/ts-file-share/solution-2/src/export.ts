import { TenantFolder } from './storage.ts';

/** Joins the files that a tenant listed in its `.export.json`. Runs every night. */
export async function exportTenant(root: string, tenant: string): Promise<string> {
  const folder = new TenantFolder(root, tenant, 'internal');
  const settings = JSON.parse((await folder.read('.export.json')).toString());
  const parts: string[] = [];
  for (const file of settings.files as string[]) {
    parts.push((await folder.read(file)).toString());
  }
  return parts.join('\n');
}
