import { buildInvoice } from './invoice.ts';
import type { Books, CloseResult, Invoice, Month } from './types.ts';
import { BillingError } from './usage.ts';

/** The invoice that closing the month now would give. */
export function previewInvoice(books: Books, contractId: string, month: Month): Invoice {
  const contract = books.contracts.find((c) => c.id === contractId);
  if (!contract) throw new BillingError(`There is no contract ${contractId}`);
  // Other contracts of the customer may use the credits first, so close all of them on a copy.
  const { invoices, failed } = closeMonth(
    {
      contracts: books.contracts.filter((c) => c.customerId === contract.customerId),
      usage: books.usage,
      credits: structuredClone(books.credits),
      invoices: [...books.invoices],
    },
    month,
  );
  const invoice = invoices.find((i) => i.contractId === contractId);
  if (!invoice) throw new BillingError(failed.find((f) => f.contractId === contractId)?.reason);
  return invoice;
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
