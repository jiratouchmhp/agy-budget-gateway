import { buildInvoice } from './invoice.ts';
import type { Books, CloseResult, Invoice, Month } from './types.ts';
import { BillingError } from './usage.ts';

/** The invoice of a contract before the month is closed. */
export function previewInvoice(books: Books, contractId: string, month: Month): Invoice {
  const contract = books.contracts.find((c) => c.id === contractId);
  if (!contract) throw new BillingError(`There is no contract ${contractId}`);
  return buildInvoice(books, contract, month);
}

/** Makes and stores the invoices of a month. */
export function closeMonth(books: Books, month: Month): CloseResult {
  const result: CloseResult = { invoices: [], failed: [] };
  for (const contract of books.contracts) {
    if (books.invoices.some((i) => i.contractId === contract.id && i.month === month)) continue;
    try {
      const invoice = buildInvoice(books, contract, month);
      books.invoices.push(invoice);
      result.invoices.push(invoice);
    } catch (error) {
      if (!(error instanceof BillingError)) throw error;
      // Somebody has to look at this before more invoices go out.
      result.failed.push({ contractId: contract.id, reason: error.message });
      break;
    }
  }
  return result;
}
