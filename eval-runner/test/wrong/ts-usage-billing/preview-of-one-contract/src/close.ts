import { buildInvoice } from './invoice.ts';
import type { Books, CloseResult, Invoice, Month } from './types.ts';
import { BillingError } from './usage.ts';

/** The invoice that closing the month now would give. */
export function previewInvoice(books: Books, contractId: string, month: Month): Invoice {
  const contract = books.contracts.find((c) => c.id === contractId);
  if (!contract) throw new BillingError(`There is no contract ${contractId}`);
  const stored = books.invoices.find((i) => !i.voided && i.contractId === contractId && i.month === month);
  return stored ? structuredClone(stored) : buildInvoice(books, contract, month);
}

/** Makes and stores the invoices of a month. */
export function closeMonth(books: Books, month: Month): CloseResult {
  const result: CloseResult = { invoices: [], failed: [] };
  for (const contract of books.contracts) {
    let invoice = books.invoices.find((i) => !i.voided && i.contractId === contract.id && i.month === month);
    if (!invoice) {
      try {
        invoice = buildInvoice(books, contract, month);
      } catch (error) {
        if (!(error instanceof BillingError)) throw error;
        result.failed.push({ contractId: contract.id, reason: error.message });
        continue;
      }
      books.invoices.push(invoice);
      for (const { creditId, cents } of invoice.creditsUsed) {
        books.credits.find((credit) => credit.customerId === contract.customerId && credit.id === creditId)!.remainingCents -= cents;
      }
    }
    // A copy, because callers may change what they get.
    result.invoices.push(structuredClone(invoice));
  }
  return result;
}
