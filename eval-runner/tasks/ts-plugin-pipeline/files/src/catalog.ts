import { normalizePrice, requireSku, trimFields } from './builtins.ts';
import { runImport } from './pipeline.ts';
import type { Callback, CatalogSummary, ImportRecord } from './types.ts';

/**
 * Legacy helper called by the nightly batch job.
 */
export function importCatalog(rows: ImportRecord[], callback: Callback<CatalogSummary>): void {
  const total = rows.length;
  runImport([trimFields, requireSku, normalizePrice], rows, (err, imported) => {
    if (err !== null && err !== undefined) {
      callback(err);
      return;
    }
    const list = imported ?? [];
    callback(null, { imported: list, skipped: total - list.length });
  });
}
